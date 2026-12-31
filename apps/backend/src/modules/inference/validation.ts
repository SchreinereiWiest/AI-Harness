import { multimodalInput, multimodalVersion } from './multimodal.js'
import { toolNames } from '../agents/tool-catalog.js'
import { z } from 'zod'
import type { AgentModelRequest, InferenceRequest, ScheduledInference } from '@ai-harness/shared'
import { renderRequest } from './render.js'
import { visionVersion } from './vision.js'
import { ApiError } from '../../http/errors.js'

const name = z.string().trim().min(1).max(256)
const digest = z.string().trim().min(1).max(256)
const kind = z.enum(['CHAT', 'EMBED', 'VISION'])
const contextTokens = z.number().int().min(512).max(32768)

export const outputLimit = z.number().int().min(1).max(16384)
export function maxOutput(policy: { maxContext: number; maxOutput?: number }) {
  return Math.min(policy.maxOutput ?? 2048, policy.maxContext - 1)
}

export const modelPolicySchema = z.strictObject({
  name,
  digest: digest.optional(),
  kinds: z.array(kind).min(1).max(3).refine((value) => new Set(value).size === value.length),
  maxContext: z.number().int().min(512).max(65536),
  defaultOutput: outputLimit.optional(),
  maxOutput: outputLimit.optional(),
  timeoutMs: z.number().int().min(10000).max(900000).optional(),
  memoryMiB: z.number().int().min(1).max(262144).optional(),
  residentMiB: z.number().int().min(1).max(262144).optional(),
  exclusiveTest: z.boolean().optional(),
  thinking: z.boolean().optional(),
  agent: z.boolean().optional(),
  agentTools: z.boolean().optional(),
  vision: z.literal(visionVersion).optional(),
}).refine((value) => (!value.residentMiB || (value.memoryMiB && value.residentMiB <= value.memoryMiB)) &&
  Boolean(value.memoryMiB || value.exclusiveTest) && (value.maxContext <= 32768 || value.agent === true) &&
  (!value.agent || Boolean(value.memoryMiB && value.digest && value.kinds.includes('CHAT'))) &&
  (!value.kinds.includes('VISION') || Boolean(value.vision && value.digest && value.memoryMiB)) &&
  (!value.agentTools || value.agent === true) && (!value.maxOutput || value.maxOutput < value.maxContext) &&
  (!value.defaultOutput || value.defaultOutput <= maxOutput(value)))

export const modelPolicies = z.array(modelPolicySchema).max(32).refine((policies) =>
  new Set(policies.map((value) => value.name)).size === policies.length)

export const residencyPolicy = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('UNMANAGED') }),
  z.strictObject({
    mode: z.literal('BOUNDED_TTL'),
    keepAliveSeconds: z.number().int().min(3).max(30),
    modelSlots: z.number().int().min(1).max(8),
  }),
])

export const inferencePolicySchema = z.strictObject({
  url: z.string().trim().min(1).max(512).nullable(),
  enabled: z.boolean(),
  drain: z.boolean(),
  slots: z.number().int().min(1).max(8),
  reserveMiB: z.number().int().min(256).max(32768),
  models: modelPolicies,
  residency: residencyPolicy.optional(),
}).refine((value) => !value.enabled || (value.url !== null && value.models.length > 0))

const selection = {
  model: z.strictObject({ nodeId: z.uuid(), name, digest: digest.nullable() }),
  routing: z.enum(['MANUAL', 'AUTO']),
  contextTokens,
}
const request = z.discriminatedUnion('kind', [
  z.strictObject({ ...selection, routing: z.literal('MANUAL'), kind: z.literal('MULTIMODAL_EMBED'), contract: z.literal(multimodalVersion),
    space: z.string().max(128), preprocessing: z.string().max(128), value: multimodalInput }),
  z.strictObject({ ...selection, routing: z.literal('MANUAL'), kind: z.literal('RENDER'), ...renderRequest }),
  z.strictObject({
    ...selection,
    kind: z.literal('CHAT'),
    messages: z.array(z.strictObject({
      role: z.enum(['user', 'assistant', 'system']),
      content: z.string().min(1).max(32768).refine((value) => Boolean(value.trim())),
    })).min(1).max(24),
    outputTokens: outputLimit,
    temperature: z.number().min(0).max(2).optional(),
    thinking: z.boolean().optional(),
  }),
  z.strictObject({
    ...selection, routing: z.literal('MANUAL'), kind: z.literal('VISION'), contract: z.literal(visionVersion),
    outputTokens: z.number().int().min(64).max(2048),
    image: z.strictObject({ id: z.uuid(), revision: z.literal(1), sha256: z.string().regex(/^[a-f0-9]{64}$/) }),
  }),
  z.strictObject({
    ...selection,
    kind: z.literal('EMBED'),
    input: z.union([z.string(), z.array(z.string())])
      .transform((value) => typeof value === 'string' ? [value] : value)
      .pipe(z.array(z.string().min(1).max(8192).refine((value) => Boolean(value.trim()))).min(1).max(8)),
  }),
])

export function parseInferenceRequest(input: unknown): InferenceRequest {
  const validated = request.safeParse(input)
  if (validated.success) {
    const value = validated.data
    if (value.kind === 'CHAT') {
      const bytes = value.messages.reduce((total, message) => total + Buffer.byteLength(message.content) + 24, 0)
      const validRoles = value.messages.at(-1)?.role === 'user' && value.messages.every((message, index) =>
        message.role !== 'system' || index === 0)
      if (validRoles && bytes + value.outputTokens <= value.contextTokens) return value
    } else if (value.kind === 'MULTIMODAL_EMBED' || value.kind === 'RENDER') {
      if (value.model.digest) return value
    } else if (value.kind === 'VISION') {
      if (value.model.digest && value.contextTokens >= 2048 && value.outputTokens + 1024 <= value.contextTokens) return value
    } else {
      const lengths = value.input.map((text) => Buffer.byteLength(text))
      if (lengths.every((length) => length <= value.contextTokens) &&
          lengths.reduce((total, length) => total + length, 0) <= 16384) return value
    }
  }
  throw new ApiError(400, 'INVALID_INFERENCE_INPUT', 'Invalid inference request or context limits.')
}

const serviceTool = z.enum(toolNames)
const callId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const text = z.string().max(49152)
const agentCall = z.strictObject({
  id: callId, name: serviceTool, arguments: z.record(z.string().max(64), z.union([z.string().max(512), z.number().safe(), z.boolean(), z.array(z.string().max(200)).max(15),
    z.array(z.record(z.string().max(32), z.union([z.string().max(200), z.number().safe()]))).max(12)])),
})
const agentMessage = z.union([
  z.strictObject({ role: z.enum(['system', 'user', 'assistant']), content: text }),
  z.strictObject({ role: z.literal('assistant'), content: text, calls: z.array(agentCall).min(1).max(4) }),
  z.strictObject({ role: z.literal('tool'), content: text, callId, name: serviceTool }),
])
const agentChat = z.strictObject({
  ...selection, kind: z.literal('CHAT'), agent: z.literal(true),
  allowedNodes: z.array(z.uuid()).min(1).max(256).optional(),
  contextTokens: z.number().int().min(512).max(65536),
  messages: z.array(agentMessage).min(1).max(48),
  outputTokens: z.number().int().min(1).max(8192), thinking: z.boolean(), localOnly: z.literal(true).optional(), tools: z.array(serviceTool).max(8),
})

export function parseScheduledInference(input: unknown): ScheduledInference {
  if (!input || typeof input !== 'object' || !('agent' in input)) return parseInferenceRequest(input)
  const parsed = agentChat.safeParse(input)
  if (parsed.success && parsed.data.model.digest) {
    const bytes = Buffer.byteLength(JSON.stringify(parsed.data.messages))
    if (bytes <= 49152 && bytes + parsed.data.outputTokens <= parsed.data.contextTokens) {
      return parsed.data satisfies AgentModelRequest
    }
  }
  throw new ApiError(400, 'INVALID_AGENT_MODEL_INPUT', 'Invalid service model request or context limits.')
}

const operator = z.object({
  INFERENCE_CONNECT_MS: z.coerce.number().int().min(250).max(15000).default(4000),
  INFERENCE_HEADER_MS: z.coerce.number().int().min(2000).max(180000).default(60000),
  INFERENCE_IDLE_MS: z.coerce.number().int().min(2000).max(120000).default(30000),
  INFERENCE_TOTAL_MS: z.coerce.number().int().min(10000).max(900000).default(180000),
  INFERENCE_QUEUE_MS: z.coerce.number().int().min(10000).max(3600000).default(180000),
  INFERENCE_RETENTION_HOURS: z.coerce.number().int().min(1).max(720).default(48),
  INFERENCE_WORKER_SLOTS: z.coerce.number().int().min(1).max(8).default(2),
})

export function readInferenceConfig(env: NodeJS.ProcessEnv = process.env) {
  const result = operator.safeParse(env)
  if (!result.success) throw new Error('Invalid or missing configuration: INFERENCE_*')
  return result.data
}

export type InferenceConfig = ReturnType<typeof readInferenceConfig>
