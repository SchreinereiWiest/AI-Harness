import type { NodeConfiguration, NodeReference } from '@ai-harness/shared'
import { z } from 'zod'
import type { Database } from '../../db/client.js'
import { inferencePolicySchema, modelPolicies, residencyPolicy } from '../inference/validation.js'
import { ApiError } from '../../http/errors.js'
import type { TargetPolicy } from '../../adapters/compute/policy.js'

const nodeInput = z.strictObject({
  name: z.string().trim().min(1).max(100),
  enabled: z.boolean(),
  ollamaUrl: z.string().trim().min(1).max(512),
  telemetryUrl: z.string().trim().min(1).max(512).nullable(),
  inference: inferencePolicySchema.optional(),
})

export const nodeId = z.uuid()

export function createRegistry(db: Database, policy: TargetPolicy) {
  async function parse(input: unknown, existing?: RegisteredNode) {
    const parsed = nodeInput.safeParse(input)
    if (!parsed.success) throw new ApiError(400, 'INVALID_COMPUTE_NODE', 'Invalid compute node configuration.')
    const { name, enabled, telemetryUrl, ollamaUrl, inference } = parsed.data
    const ollama = ollamaUrl === existing?.ollamaUrl ? ollamaUrl : await policy.approvedEndpoint('ollama', ollamaUrl)
    const telemetry = telemetryUrl === existing?.telemetryUrl ? telemetryUrl :
      telemetryUrl && await policy.approvedEndpoint('telemetry', telemetryUrl)
    if (!ollama || (telemetryUrl && !telemetry)) {
      throw new ApiError(422, 'COMPUTE_TARGET_BLOCKED', 'The operator must approve both configured endpoints.')
    }
    const base = { name, enabled, ollamaUrl: ollama, telemetryUrl: telemetry }
    const residency = inference?.residency ?? (existing && inferenceConfiguration(existing).residency)
    if (residency?.mode === 'BOUNDED_TTL') {
      const inferenceUrl = inference ? inference.url : existing?.inferenceUrl
      if (!inferenceUrl || !policy.ollamaResidency(inferenceUrl, ollama)) {
        throw new ApiError(422, 'RESIDENCY_UNSUPPORTED', 'The operator must approve the Ollama residency binding.')
      }
    }
    if (!inference) return { ...base, inferenceUrl: undefined, inferenceResidency: undefined }
    const url = inference.url && await policy.approvedEndpoint('inference', inference.url)
    if ((inference.enabled && !url) ||
        (inference.url && !url && inference.url !== existing?.inferenceUrl)) {
      throw new ApiError(422, 'INFERENCE_TARGET_BLOCKED', 'The operator must approve the separate inference endpoint.')
    }
    return {
      ...base, inferenceUrl: url ?? inference.url, inferenceEnabled: inference.enabled,
      inferenceDrain: inference.drain, inferenceSlots: inference.slots,
      inferenceReserveMiB: inference.reserveMiB, inferenceModels: inference.models,
      inferenceResidency: inference.residency,
    }
  }

  async function save(input: unknown, id?: string) {
    const current = id ? await db.computeNode.findUnique({ where: { id } }) : null
    if (id && !current) return undefined
    return db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215901)`
      const data = await parse(input, current ?? undefined)
      const url = data.inferenceUrl === undefined ? current?.inferenceUrl : data.inferenceUrl
      const residency = data.inferenceResidency ?? (current ? inferenceConfiguration(current).residency : undefined)
      const peers = await tx.computeNode.findMany({ where: {
        ...(id ? { id: { not: id } } : {}),
        OR: [{ ollamaUrl: data.ollamaUrl }, ...(url ? [{ inferenceUrl: url }] : [])],
      } })
      if (peers.some((peer) => residency?.mode === 'BOUNDED_TTL' || inferenceConfiguration(peer).residency.mode === 'BOUNDED_TTL')) {
        throw new ApiError(409, 'RESIDENCY_RUNTIME_DUPLICATE', 'Register a managed runtime on a single compute node.')
      }
      if (!current) return tx.computeNode.create({ data })
      const [updated] = await tx.computeNode.updateManyAndReturn({ where: { id: current.id, updatedAt: current.updatedAt }, data })
      if (!updated) throw new ApiError(409, 'COMPUTE_NODE_CHANGED', 'The compute node was modified. Refresh and retry.')
      await tx.inferenceModelSwitch.deleteMany({ where: { nodeId: updated.id } })
      return updated
    })
  }

  return {
    list: () => db.computeNode.findMany({ orderBy: [{ name: 'asc' }, { id: 'asc' }] }),
    find: (id: string) => db.computeNode.findUnique({ where: { id } }),
    create: async (input: unknown) => (await save(input))!,
    replace: (id: string, input: unknown) => save(input, id),
  }
}

export type NodeRegistry = ReturnType<typeof createRegistry>
export type RegisteredNode = Awaited<ReturnType<NodeRegistry['list']>>[number]

export function nodeReference({ id, name, enabled, backend }: RegisteredNode): NodeReference {
  return { id, name, enabled, backend }
}

export function nodeConfiguration(node: RegisteredNode): NodeConfiguration {
  return {
    ...nodeReference(node), ollamaUrl: node.ollamaUrl, telemetryUrl: node.telemetryUrl,
    updatedAt: node.updatedAt.toISOString(), inference: inferenceConfiguration(node),
  }
}


export function inferenceConfiguration(node: RegisteredNode) {
  const policies = modelPolicies.safeParse(node.inferenceModels)
  const residency = residencyPolicy.safeParse(node.inferenceResidency)
  return {
    url: node.inferenceUrl, enabled: node.inferenceEnabled, drain: node.inferenceDrain,
    slots: node.inferenceSlots, reserveMiB: node.inferenceReserveMiB,
    models: policies.success ? policies.data : [],
    residency: residency.success ? residency.data : { mode: 'UNMANAGED' as const },
  }
}
