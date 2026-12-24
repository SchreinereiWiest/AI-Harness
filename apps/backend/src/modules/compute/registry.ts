import type { NodeConfiguration, NodeReference } from '@ai-harness/shared'
import { z } from 'zod'
import type { Database } from '../../db/client.js'
import { ApiError } from '../../http/errors.js'
import type { TargetPolicy } from '../../adapters/compute/policy.js'

const nodeInput = z.strictObject({
  name: z.string().trim().min(1).max(100),
  enabled: z.boolean(),
  ollamaUrl: z.string().trim().min(1).max(512),
  telemetryUrl: z.string().trim().min(1).max(512).nullable(),
})

export const nodeId = z.uuid()

export function createRegistry(db: Database, policy: TargetPolicy) {
  function parse(input: unknown, existing?: { ollamaUrl: string; telemetryUrl: string | null }) {
    const parsed = nodeInput.safeParse(input)
    if (!parsed.success) throw new ApiError(400, 'INVALID_COMPUTE_NODE', 'Invalid compute node configuration.')
    const { name, enabled, telemetryUrl, ollamaUrl } = parsed.data
    const ollama = ollamaUrl === existing?.ollamaUrl ? ollamaUrl : policy.approvedUrl('ollama', ollamaUrl)
    const telemetry = telemetryUrl === existing?.telemetryUrl ? telemetryUrl :
      telemetryUrl && policy.approvedUrl('telemetry', telemetryUrl)
    if (!ollama || (telemetryUrl && !telemetry)) {
      throw new ApiError(422, 'COMPUTE_TARGET_BLOCKED', 'The operator must approve both configured endpoints.')
    }
    return { name, enabled, ollamaUrl: ollama, telemetryUrl: telemetry }
  }

  return {
    list: () => db.computeNode.findMany({ orderBy: [{ name: 'asc' }, { id: 'asc' }] }),
    find: (id: string) => db.computeNode.findUnique({ where: { id } }),
    create: (input: unknown) => db.computeNode.create({ data: parse(input) }),
    async replace(id: string, input: unknown) {
      const current = await db.computeNode.findUnique({ where: { id } })
      if (!current) return undefined
      const rows = await db.computeNode.updateManyAndReturn({
        where: { id, updatedAt: current.updatedAt }, data: parse(input, current),
      })
      if (!rows.length) throw new ApiError(409, 'COMPUTE_NODE_CHANGED', 'The compute node was modified. Refresh and retry.')
      return rows[0]
    },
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
    updatedAt: node.updatedAt.toISOString(),
  }
}
