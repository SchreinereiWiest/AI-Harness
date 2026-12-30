import type { toolSchema } from '../../modules/agents/tool-catalog.js'
import { z } from 'zod'
import { decodeBody, RemoteFailure, runtimeId, type TargetClient } from './transport.js'

const id = z.string().regex(runtimeId)
const label = z.string().max(128).nullish().transform((value) => value?.trim() || null)
const count = z.number().int().min(0).max(10_000_000).nullish().transform((value) => value ?? null)
const statusSchema = z.object({
  run_id: id.optional(), status: z.string().max(64), session_id: id.nullish(),
  output: z.string().max(262144).nullish(), runtime: z.object({ provider: label, model: label }).nullish(),
  usage: z.object({ input_tokens: count, output_tokens: count }).nullish(),
  pending_controls: z.union([z.array(z.unknown()).max(32), z.record(z.string(), z.unknown())]).nullish(),
  admission_id: id.nullish(), execution_generation: z.number().int().safe().nonnegative().nullish(),
  reason: z.literal('run_deadline').optional(),
})
const eventSchema = z.object({
  run_id: id, seq: z.number().int().safe().nonnegative(),
  event: z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/), delta: z.string().max(16384).optional(),
})
const capabilitiesSchema = z.object({
  auth: z.object({ type: z.literal('bearer'), required: z.literal(true) }),
  runtime: z.object({ mode: z.literal('server_agent') }),
  features: z.object({ run_submission: z.literal(true) }),
  endpoints: z.record(z.string(), z.object({ method: z.string(), path: z.string() })).optional(),
  // Erweiterung des expliziten Node-Adapters. Native Hermes-Capabilities sind kein Egress-Nachweis.
  harness_bridge: z.object({
    contract: z.literal('run-bound-v1'), pin: z.string().max(128), model_gateway_only: z.literal(true),
    effective_tools: z.array(z.string().regex(/^[a-z_]{1,48}$/)).max(8), autonomous_jobs: z.literal(false),
    run_timeout_seconds: z.number().int().min(30).max(900).optional(),
    max_output_tokens: z.number().int().min(64).max(8192).optional(),
    profile_instructions: z.literal(true).optional(), tool_manifest: z.literal(1).optional(),
  }).optional(),
})

function checked<S extends z.ZodType>(schema: S, input: unknown): z.infer<S> {
  const result = schema.safeParse(input)
  if (!result.success) throw new RemoteFailure('invalid_response')
  return result.data
}

function json(input: string): unknown {
  try {
    return JSON.parse(input) as unknown
  } catch {
    throw new RemoteFailure('invalid_response')
  }
}

export type HermesStatus = z.infer<typeof statusSchema>
export type HermesEvent = { cursor: string | null; seq: number | null; event: string; delta?: string }

export async function readHermesEvents(body: AsyncIterable<Buffer>, runId: string, receive: (event: HermesEvent) => Promise<void>) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let pending = ''
  let fields: string[] = []
  let bytes = 0
  let frames = 0

  async function line(value: string) {
    if (value.startsWith(':')) return
    if (value) {
      bytes += Buffer.byteLength(value)
      if (bytes > 65536) throw new RemoteFailure('invalid_response')
      fields.push(value)
      return
    }
    const frame = fields
    fields = []
    bytes = 0
    const data = frame.filter((entry) => entry.startsWith('data:')).map((entry) => entry.slice(5).trimStart()).join('\n')
    if (!data) return
    if (++frames > 1024) throw new RemoteFailure('invalid_response')
    const raw = json(data)
    if (z.object({ run_id: z.literal(runId), event: z.literal('replay.truncated') }).safeParse(raw).success) {
      await receive({ cursor: null, seq: null, event: 'replay.truncated' })
      return
    }
    const event = checked(eventSchema, raw)
    const cursor = frame.find((entry) => entry.startsWith('id:'))?.slice(3).trim()
    const name = frame.find((entry) => entry.startsWith('event:'))?.slice(6).trim()
    if (cursor !== String(event.seq) || event.run_id !== runId || (name && name !== 'message' && name !== event.event)) {
      throw new RemoteFailure('invalid_response')
    }
    await receive({ cursor, seq: event.seq, event: event.event,
      delta: event.event === 'message.delta' ? event.delta : undefined })
  }

  for await (const chunk of body) {
    pending += decoder.decode(chunk, { stream: true })
    const lines = pending.split('\n')
    pending = lines.pop()!
    for (const value of lines) await line(value.replace(/\r$/, ''))
    if (pending.length > 65536) throw new RemoteFailure('invalid_response')
  }
  decoder.decode()
  // Ein abgebrochener letzter Frame wird beim Reconnect erneut gelesen.
}

export function createHermes(client: Pick<TargetClient, 'hermes'>, url: string) {
  return {
    async discover(signal: AbortSignal) {
      const [m, c, t] = await Promise.all([
        client.hermes(url, 'models', signal, decodeBody),
        client.hermes(url, 'capabilities', signal, decodeBody),
        client.hermes(url, 'toolsets', signal, decodeBody),
      ])
      const models = checked(z.object({ data: z.array(z.object({ id })).min(1).max(32) }), json(m.value))
      const capabilities = checked(capabilitiesSchema, json(c.value))
      const toolsets = checked(z.object({ data: z.array(z.object({
        name: id, enabled: z.boolean(), tools: z.array(z.string().max(128)).max(128),
      })).max(128) }), json(t.value))
      return { models: models.data.map((model) => model.id), capabilities, toolsets: toolsets.data }
    },
    async submit(input: string, key: string, delegation: string, signal: AbortSignal, instructions?: string, manifest?: ReturnType<typeof toolSchema>[]) {
      const response = await client.hermes(url, 'submit', signal, decodeBody, { submit: { input, key, delegation, ...(instructions ? { instructions } : {}), ...(manifest ? { manifest } : {}) } })
      if (response.status !== 202) return { status: response.status, runId: null, replayed: false }
      const result = checked(z.object({ run_id: id }), json(response.value))
      return { status: response.status, runId: result.run_id, replayed: response.replayed }
    },
    async status(runId: string, signal: AbortSignal) {
      const response = await client.hermes(url, 'status', signal, decodeBody, { id: runId })
      if (response.status === 404) return null
      const result = checked(statusSchema, json(response.value))
      if (result.run_id && result.run_id !== runId) throw new RemoteFailure('invalid_response')
      return result
    },
    async events(runId: string, cursor: string | null, signal: AbortSignal, receive: (event: HermesEvent) => Promise<void>) {
      await client.hermes(url, 'events', signal, (body) => readHermesEvents(body, runId, receive),
        { id: runId, cursor: cursor ?? undefined })
    },
    async cancel(runId: string, queued: boolean, signal: AbortSignal) {
      const response = await client.hermes(url, queued ? 'cancel' : 'stop', signal, decodeBody, { id: runId })
      return [200, 202, 204].includes(response.status)
    },
  }
}

export type Hermes = ReturnType<typeof createHermes>
