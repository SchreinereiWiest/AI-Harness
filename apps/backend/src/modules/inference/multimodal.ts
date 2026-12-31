import { readFileSync } from 'node:fs'
import { z } from 'zod'
import type { InferenceRequest } from '@ai-harness/shared'
import { decodeBody, RemoteFailure, type TargetClient } from '../../adapters/compute/transport.js'
import type { Database } from '../../db/client.js'
import { createFileStore } from '../assistant/files.js'
import type { ComputeModule } from '../compute/index.js'

export const multimodalVersion = 'local-multimodal-embedding-v1'
const label = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/)
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/)
const space = z.strictObject({
  version: z.literal(1), modelDigest: digest, space: label, preprocessing: label,
  dimensions: z.number().int().min(1).max(2048),
})
const configuration = z.strictObject({
  verifiedLocalModel: z.literal(true), nodeId: z.uuid(), url: z.string().max(512), model: label,
  contract: space, estimatedMiB: z.number().int().min(256).max(65536),
  timeoutMs: z.number().int().min(10000).max(120000).default(30000),
})
export type MultimodalDeployment = z.infer<typeof configuration>
export const multimodalInput = z.discriminatedUnion('modality', [
  z.strictObject({ modality: z.literal('image'), image: z.strictObject({
    id: z.uuid(), revision: z.literal(1), sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }) }),
  z.strictObject({ modality: z.literal('text'), text: z.string().trim().min(1).max(1024)
    .refine(text => Buffer.byteLength(text) <= 2048) }),
])

export async function multimodalDeployment(compute: ComputeModule): Promise<MultimodalDeployment | undefined> {
  try {
    const file = process.env.MULTIMODAL_PROVIDER_FILE
    if (!file) return undefined
    const model = configuration.parse(JSON.parse(readFileSync(file, 'utf8')))
    return await compute.policy.approvedEndpoint('multimodal', model.url) ? model : undefined
  } catch {
    return undefined
  }
}

export function permitsMultimodal(input: Extract<InferenceRequest, { kind: 'MULTIMODAL_EMBED' }>, deployment?: MultimodalDeployment) {
  return deployment && input.model.nodeId === deployment.nodeId && input.model.name === deployment.model &&
    input.model.digest === deployment.contract.modelDigest && input.space === deployment.contract.space &&
    input.preprocessing === deployment.contract.preprocessing ? deployment : undefined
}

const vectorResult = space.extend({
  modality: z.enum(['image', 'text']),
  vector: z.array(z.number().finite()).min(1).max(2048),
})

export async function embedInSharedSpace(client: Pick<TargetClient, 'multimodal'>, deployment: MultimodalDeployment,
  imageOrText: { modality: 'image'; image: Buffer } | { modality: 'text'; text: string }, signal: AbortSignal, dispatch: () => void) {
  const started = Date.now()
  const response = await client.multimodal(deployment.url, {
    ...deployment.contract, model: deployment.model, modality: imageOrText.modality,
    ...(imageOrText.modality === 'image' ? { image: imageOrText.image.toString('base64') } : { text: imageOrText.text }),
  }, signal, decodeBody, dispatch)
  let result
  try { result = vectorResult.parse(JSON.parse(response)) } catch { throw new RemoteFailure('invalid_response') }
  const expected = deployment.contract
  if (result.modelDigest !== expected.modelDigest || result.space !== expected.space || result.preprocessing !== expected.preprocessing ||
      result.dimensions !== expected.dimensions || result.modality !== imageOrText.modality ||
      result.vector.length !== expected.dimensions) throw new RemoteFailure('invalid_response')
  const norm = Math.hypot(...result.vector)
  if (norm < 0.99 || norm > 1.01) throw new RemoteFailure('invalid_response')
  const { vector, ...metadata } = result
  return {
    text: JSON.stringify({ ...metadata, contract: multimodalVersion, dataPolicy: 'LOCAL_ONLY' }),
    embeddings: [vector], usage: { providerMs: Date.now() - started, loadMs: null, promptTokens: null, outputTokens: null,
      promptPerSecond: null, outputPerSecond: null },
  }
}

export function createMultimodalExecutor(compute: ComputeModule, db: Database, client: TargetClient,
  loadImage?: (ref: import('@ai-harness/shared').ArtifactInputRef, owner: string, job?: string) => Promise<Buffer>) {
  const files = createFileStore(db)
  return async (input: Extract<InferenceRequest, { kind: 'MULTIMODAL_EMBED' }>, job: { ownerId: string; id?: string },
    parent: AbortSignal, dispatch: (state: boolean) => void) => {
    const imageBytes = async (ref: import('@ai-harness/shared').ArtifactInputRef) =>
      loadImage ? loadImage(ref, job.ownerId, job.id) : files.read(ref.id, job.ownerId, ref.revision, ref.sha256)
    const deployment = permitsMultimodal(input, await multimodalDeployment(compute))
    if (!deployment) throw new RemoteFailure('blocked')
    const signal = AbortSignal.any([parent, AbortSignal.timeout(deployment.timeoutMs)])
    const data = input.value.modality === 'image' ? {
      modality: 'image' as const, image: await imageBytes(input.value.image),
    } : input.value
    signal.throwIfAborted()
    const result = await embedInSharedSpace(client, deployment, data, signal, () => dispatch(true))
    dispatch(false)
    if (input.value.modality === 'image') {
      await imageBytes(input.value.image)
    }
    return result
  }
}

export type MultimodalExecutor = ReturnType<typeof createMultimodalExecutor>
