import { z } from 'zod'
import type { InferenceRequest } from '@ai-harness/shared'
import { decodeBody, RemoteFailure, type TargetClient } from './transport.js'
import type { InferenceConfig } from '../../modules/inference/validation.js'

export interface ProviderUsage {
  providerMs: number | null
  loadMs: number | null
  promptTokens: number | null
  outputTokens: number | null
  promptPerSecond: number | null
  outputPerSecond: number | null
}

type ProviderResult = { text: string | null; embeddings: number[][] | null; usage: ProviderUsage }
type Hooks = { delta: (text: string) => Promise<void>; dispatched: () => void }

export interface InferenceProvider {
  readonly capabilities: readonly ('CHAT' | 'EMBED')[]
  execute(url: string, model: string, request: InferenceRequest, signal: AbortSignal, hooks: Hooks): Promise<ProviderResult>
}

function number(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function count(value: unknown) {
  const numeric = number(value)
  return Number.isSafeInteger(numeric) ? numeric : null
}

function providerUsage(value: Record<string, unknown>): ProviderUsage {
  const prompt = count(value.prompt_eval_count)
  const output = count(value.eval_count)
  const ratio = (tokens: number | null, duration: unknown) => {
    const nanos = number(duration)
    return tokens !== null && nanos ? number(tokens / (nanos / 1e9)) : null
  }
  const millis = (duration: unknown) => number(duration) === null ? null : number(duration)! / 1e6
  return {
    providerMs: millis(value.total_duration), loadMs: millis(value.load_duration),
    promptTokens: prompt, outputTokens: output,
    promptPerSecond: ratio(prompt, value.prompt_eval_duration), outputPerSecond: ratio(output, value.eval_duration),
  }
}

function jsonObject(line: string): Record<string, unknown> {
  try {
    const object: unknown = JSON.parse(line)
    if (typeof object === 'object' && object !== null && !Array.isArray(object)) {
      return object as Record<string, unknown>
    }
  } catch {
    // Fremde Antwortinhalte bleiben im Adapter.
  }
  throw new RemoteFailure('invalid_response')
}

const chatFrame = z.object({
  done: z.boolean(),
  message: z.object({ content: z.string().optional(), tool_calls: z.array(z.unknown()).optional() }).optional(),
})

export async function readChat(body: AsyncIterable<Buffer>, delta: Hooks['delta']): Promise<ProviderResult> {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let pending = ''
  let text = ''
  let usage: ProviderUsage | undefined
  let frames = 0

  async function frame(line: string) {
    if (!line.trim()) return
    if (line.length > 65536 || usage || ++frames > 12000) throw new RemoteFailure('invalid_response')
    const raw = jsonObject(line)
    const result = chatFrame.safeParse(raw)
    if (!result.success || 'error' in raw || result.data.message?.tool_calls?.length) {
      throw new RemoteFailure('invalid_response')
    }
    const content = result.data.message?.content
    if (content) {
      text += content
      if (text.length > 100_000) throw new RemoteFailure('invalid_response')
      await delta(content)
    }
    if (result.data.done) usage = providerUsage(raw)
  }

  for await (const chunk of body) {
    try {
      pending += decoder.decode(chunk, { stream: true })
    } catch {
      throw new RemoteFailure('invalid_response')
    }
    const lines = pending.split('\n')
    pending = lines.pop()!
    for (const line of lines) await frame(line)
    if (pending.length > 65536) throw new RemoteFailure('invalid_response')
  }
  try {
    pending += decoder.decode()
  } catch {
    throw new RemoteFailure('invalid_response')
  }
  await frame(pending)
  if (!usage) throw new RemoteFailure('invalid_response')
  return { text, embeddings: null, usage }
}

export async function readEmbeddings(body: AsyncIterable<Buffer>, count: number): Promise<ProviderResult> {
  const raw = jsonObject(await decodeBody(body))
  const parsed = z.array(z.array(z.number()).min(1).max(8192)).length(count).safeParse(raw.embeddings)
  if ('error' in raw || !parsed.success || !parsed.data.every((vector) => vector.length === parsed.data[0]?.length)) {
    throw new RemoteFailure('invalid_response')
  }
  return { text: null, embeddings: parsed.data, usage: providerUsage(raw) }
}

export function createOllamaInference(client: Pick<TargetClient, 'infer'>, config: InferenceConfig): InferenceProvider {
  const budget = {
    connect: config.INFERENCE_CONNECT_MS, idle: config.INFERENCE_IDLE_MS, total: config.INFERENCE_TOTAL_MS,
  }
  return {
    capabilities: ['CHAT', 'EMBED'],
    async execute(url, model, input, signal, hooks) {
      const options = { num_ctx: input.contextTokens }
      if (input.kind === 'EMBED') {
        return client.infer(url, 'embed', { model, input: input.input, truncate: false, options },
          signal, budget, (body) => readEmbeddings(body, input.input.length), hooks.dispatched)
      }
      return client.infer(url, 'chat', {
        model, messages: input.messages, stream: true, think: input.thinking === true,
        options: {
          ...options, num_predict: input.outputTokens,
          ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
        },
      }, signal, budget, (body) => readChat(body, hooks.delta), hooks.dispatched)
    },
  }
}
