import { z } from 'zod'
import type { InferenceRequest } from '@ai-harness/shared'
import { ApiError } from '../../http/errors.js'

const name = z.string().trim().min(1).max(256)
const digest = z.string().trim().min(1).max(256)
const kind = z.enum(['CHAT', 'EMBED'])
const contextTokens = z.number().int().min(512).max(32768)

export const modelPolicySchema = z.strictObject({
  name,
  digest: digest.optional(),
  kinds: z.array(kind).min(1).max(2).refine((value) => new Set(value).size === value.length),
  maxContext: contextTokens,
  memoryMiB: z.number().int().min(1).max(262144).optional(),
  residentMiB: z.number().int().min(1).max(262144).optional(),
  exclusiveTest: z.boolean().optional(),
  thinking: z.boolean().optional(),
}).refine((value) => (!value.residentMiB || (value.memoryMiB && value.residentMiB <= value.memoryMiB)) &&
  Boolean(value.memoryMiB || value.exclusiveTest))

export const modelPolicies = z.array(modelPolicySchema).max(32).refine((policies) =>
  new Set(policies.map((value) => value.name)).size === policies.length)

export const inferencePolicySchema = z.strictObject({
  url: z.string().trim().min(1).max(512).nullable(),
  enabled: z.boolean(),
  drain: z.boolean(),
  slots: z.number().int().min(1).max(8),
  reserveMiB: z.number().int().min(256).max(32768),
  models: modelPolicies,
}).refine((value) => !value.enabled || (value.url !== null && value.models.length > 0))

const selection = {
  model: z.strictObject({ nodeId: z.uuid(), name, digest: digest.nullable() }),
  routing: z.enum(['MANUAL', 'AUTO']),
  contextTokens,
}
const request = z.discriminatedUnion('kind', [
  z.strictObject({
    ...selection,
    kind: z.literal('CHAT'),
    messages: z.array(z.strictObject({
      role: z.enum(['user', 'assistant', 'system']),
      content: z.string().min(1).max(8192).refine((value) => Boolean(value.trim())),
    })).min(1).max(24),
    outputTokens: z.number().int().min(1).max(2048),
    temperature: z.number().min(0).max(2).optional(),
    thinking: z.boolean().optional(),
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
      if (validRoles && bytes <= 16384 && bytes + value.outputTokens <= value.contextTokens) return value
    } else {
      const lengths = value.input.map((text) => Buffer.byteLength(text))
      if (lengths.every((length) => length <= value.contextTokens) &&
          lengths.reduce((total, length) => total + length, 0) <= 16384) return value
    }
  }
  throw new ApiError(400, 'INVALID_INFERENCE_INPUT', 'Invalid inference request or context limits.')
}

const operator = z.object({
  INFERENCE_CONNECT_MS: z.coerce.number().int().min(250).max(15000).default(4000),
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
