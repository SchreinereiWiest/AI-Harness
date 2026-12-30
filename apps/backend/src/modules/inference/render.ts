import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import { z } from 'zod'
import type { InferenceRequest } from '@ai-harness/shared'
import { createComfyProvider, renderTemplate } from '../../adapters/compute/comfy.js'
import { RemoteFailure, type TargetClient } from '../../adapters/compute/transport.js'
import { ApiError } from '../../http/errors.js'
import type { Database } from '../../db/client.js'
import { createFileStore } from '../assistant/files.js'
import type { ComputeModule } from '../compute/index.js'

const settings = z.strictObject({
  nodeId: z.uuid(), url: z.string().max(512),
  verifiedExclusiveInstance: z.literal(true),
  template: renderTemplate, timeoutMs: z.number().int().min(30000).max(300000).default(120000),
})
export type RenderDeployment = z.infer<typeof settings> & { digest: string }
export const renderModel = 'comfy-text-to-image-v1'
export const renderRequest = {
  contract: z.literal(renderModel), turnId: z.uuid(),
  prompt: z.string().trim().min(1).max(1000), seed: z.number().int().min(0).max(2 ** 32 - 1),
  size: z.enum(['512x512', '512x768', '768x512']), steps: z.number().int().min(8).max(28),
}

export async function renderDeployment(compute: ComputeModule): Promise<RenderDeployment | undefined> {
  try {
    const file = process.env.COMFY_WORKFLOW_FILE
    if (!file || !process.env.APP_ARTIFACT_ROOT) return undefined
    const model = settings.parse(JSON.parse(readFileSync(file, 'utf8')))
    if (!await compute.policy.approvedEndpoint('comfy', model.url)) return undefined
    return { ...model, digest: createHash('sha256').update(JSON.stringify(model.template)).digest('hex') }
  } catch {
    return undefined
  }
}

export function permitsRender(input: Extract<InferenceRequest, { kind: 'RENDER' }>, deployment?: RenderDeployment) {
  return deployment && input.model.nodeId === deployment.nodeId &&
    input.model.name === renderModel && input.model.digest === deployment.digest ? deployment : undefined
}

export async function assertRenderTurn(db: Pick<Database, 'conversationTurn'>, owner: string, turnId: string) {
  const turn = await db.conversationTurn.findFirst({
    where: {
      id: turnId, conversation: { ownerId: owner },
      OR: [{ job: { status: 'SUCCEEDED' } }, { run: { status: 'SUCCEEDED' } }],
    }, select: { id: true },
  })
  if (!turn) throw new ApiError(404, 'RENDER_TURN_UNAVAILABLE', 'The render destination is unavailable.')
}

export function createRenderExecutor(compute: ComputeModule, db: Database, client: TargetClient) {
  const files = createFileStore(db)
  return async (input: Extract<InferenceRequest, { kind: 'RENDER' }>, job: { id: string; ownerId: string },
    parent: AbortSignal, dispatch: (state: boolean) => void) => {
    const deployment = permitsRender(input, await renderDeployment(compute))
    if (!deployment) throw new RemoteFailure('blocked')
    await assertRenderTurn(db, job.ownerId, input.turnId)
    const start = Date.now()
    const signal = AbortSignal.any([parent, AbortSignal.timeout(deployment.timeoutMs)])
    const provider = createComfyProvider(client, deployment.url, deployment.template)
    const receipt = await provider.submit(job.id, {
      prompt: input.prompt, seed: input.seed, size: input.size, steps: input.steps,
    }, signal, () => dispatch(true))
    for (;;) {
      const status = await provider.status(receipt, signal)
      if (status.state === 'failed') {
        dispatch(false)
        throw new RemoteFailure('invalid_response')
      }
      if (status.state === 'completed') break
      await wait(1000, undefined, { signal })
    }
    dispatch(false)
    const result = await provider.artifact(receipt, signal)
    await assertRenderTurn(db, job.ownerId, input.turnId)
    signal.throwIfAborted()
    await files.stage(job.ownerId, input.turnId, job.id, 'Lokaler Render', result.sha256, result.bytes, result.provenance)
    return {
      text: '[Lokalen Render ansehen](/ergebnisse/' + job.id + ')',
      embeddings: null, usage: { providerMs: Date.now() - start, loadMs: null, promptTokens: null, outputTokens: null,
        promptPerSecond: null, outputPerSecond: null },
    }
  }
}

export type RenderExecutor = ReturnType<typeof createRenderExecutor>
