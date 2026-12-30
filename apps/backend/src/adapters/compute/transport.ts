import { X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { checkServerIdentity } from 'node:tls'
import { privateAddress } from '../../modules/integrations/deployment.js'
import { Resolver } from 'node:dns/promises'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import type { ServiceState } from '@ai-harness/shared'
import type { TargetPolicy, TargetService } from './policy.js'

type FailureState = Extract<ServiceState, 'unreachable' | 'timeout' | 'unauthorized' | 'invalid_response' | 'blocked'>

export class RemoteFailure extends Error {
  constructor(public readonly state: FailureState, public readonly phase?: 'connect' | 'header' | 'idle' | 'total') {
    super(state)
  }
}

export function failureState(error: unknown): FailureState {
  return error instanceof RemoteFailure ? error.state : 'unreachable'
}

export type ResolveTarget = (host: string, signal: AbortSignal) => Promise<string[]>

async function resolveTarget(host: string, signal: AbortSignal) {
  const resolver = new Resolver({ tries: 1 })
  const cancel = () => resolver.cancel()
  signal.throwIfAborted()
  signal.addEventListener('abort', cancel, { once: true })
  const noRecords = (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENODATA' || error.code === 'ENOTFOUND') return []
    throw error
  }
  try {
    const [ipv4, ipv6] = await Promise.all([
      resolver.resolve4(host).catch(noRecords),
      resolver.resolve6(host).catch(noRecords),
    ])
    return [...ipv4, ...ipv6]
  } finally {
    signal.removeEventListener('abort', cancel)
    resolver.cancel()
  }
}

const limitBytes = 2 * 1024 * 1024

function normalizedIp(address: string | undefined) {
  return address && isIP(address) === 6 ? new URL(`http://[${address}]`).hostname : address
}

const operations = {
  version: '/api/version',
  catalog: '/api/tags',
  running: '/api/ps',
  metrics: '/metrics',
  chat: '/api/chat',
  embed: '/api/embed',
} as const

type ReadOperation = 'version' | 'catalog' | 'running' | 'metrics'
export type InferenceOperation = 'chat' | 'embed'
type BodyReader<T> = (body: AsyncIterable<Buffer>) => Promise<T>
type RequestBudget = { total: number; connect?: number; idle?: number; header?: number }
export const runtimeId = /^[A-Za-z0-9_-]{1,128}$/
export type ToolManifest = object[] | { version: 2; payload: string; signature: string }
type HermesOperation = 'models' | 'capabilities' | 'toolsets' | 'submit' | 'status' | 'events' | 'stop' | 'cancel'
type ExchangeOptions = { statuses: number[]; bridge?: boolean; contentType?: string; headers?: Record<string, string>; sse?: boolean; localOnly?: boolean }

export function createTargetClient(policy: TargetPolicy, timeoutMs: number, resolve: ResolveTarget = resolveTarget) {
  async function exchange<T>(
    service: TargetService, baseUrl: string, path: string, parent: AbortSignal,
    budget: RequestBudget, limit: number, consume: BodyReader<T>, body?: string | Buffer, dispatched?: () => void,
    options: ExchangeOptions = { statuses: [200] },
  ) {
    const target = await policy.connectionTarget(service, baseUrl)
    if (!target || ((service === 'inference' || service === 'hermes' || service === 'speech' || service === 'comfy' || service === 'multimodal') && (target.url.protocol !== 'https:' || !target.token))) {
      throw new RemoteFailure('blocked')
    }

    const deadline = AbortSignal.timeout(budget.total)
    const connection = new AbortController()
    const timer = budget.connect ? setTimeout(() => connection.abort(), budget.connect) : undefined
    let responseTimer: NodeJS.Timeout | undefined
    const signal = AbortSignal.any([parent, deadline, connection.signal])
    try {
      const addresses = isIP(target.hostname) ? [target.hostname] : await resolve(target.hostname, signal)
      signal.throwIfAborted()
      if (addresses.length === 0) throw new RemoteFailure('unreachable')
      if (!addresses.every((address) => target.permits(address) && (!options.localOnly || privateAddress(address)))) {
        throw new RemoteFailure('blocked')
      }

      // Die Verbindung nutzt die geprüfte numerische Adresse. TLS prüft den Originalnamen.
      const address = addresses[0]
      const tls = target.url.protocol === 'https:'
      const request = tls ? httpsRequest : httpRequest
      return await new Promise<{ status: number; replayed: boolean; value: T }>((resolveBody, reject) => {
        const outgoing = request({
          hostname: address,
          port: target.url.port || (tls ? 443 : 80),
          path: target.prefix + path,
          method: body === undefined ? 'GET' : 'POST',
          servername: tls && !isIP(target.hostname) ? target.hostname : undefined,
          rejectUnauthorized: true,
          ...(target.caFile ? { ca: readFileSync(target.caFile), checkServerIdentity: (host, presented) => {
            const error = checkServerIdentity(host, presented)
            if (error) return error
            if (!target.verify?.(new X509Certificate(presented.raw))) return new RemoteFailure('blocked')
          } } : {}),
          agent: false,
          signal,
          headers: {
            Host: target.url.host,
            Accept: options.sse ? 'text/event-stream' : path.endsWith('/metrics') ? 'text/plain; version=0.0.4' :
              path === '/api/chat' ? 'application/x-ndjson' : 'application/json',
            ...(body === undefined ? {} : {
              'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
            }),
            ...(target.token ? { Authorization: `Bearer ${target.token}` } : {}),
            ...options.headers,
          },
        }, async (response) => {
          clearTimeout(responseTimer)
          if (budget.idle) response.setTimeout(budget.idle, () => outgoing.destroy(new RemoteFailure('timeout', 'idle')))
          try {
            const status = response.statusCode ?? 0
            if (status === 401 || status === 403) throw new RemoteFailure('unauthorized')
            if (status >= 500 && !options.bridge) throw new RemoteFailure('unreachable')
            if (!options.statuses.includes(status) || Number(response.headers['content-length']) > limit ||
                (status === 200 && options.contentType && response.headers['content-type']?.split(';')[0] !== options.contentType) ||
                (options.sse && !/^text\/event-stream(?:;|$)/i.test(response.headers['content-type'] ?? ''))) {
              throw new RemoteFailure('invalid_response')
            }
            resolveBody({ status, replayed: response.headers['idempotency-replayed'] === 'true',
              value: await consume(bounded(response, status === 200 ? limit : Math.min(limit, 4096))) })
          } catch (error) {
            reject(error)
            response.destroy()
          }
        })
        outgoing.once('socket', (socket) => {
          socket.once(tls ? 'secureConnect' : 'connect', () => {
            if (normalizedIp(socket.remoteAddress) !== normalizedIp(address)) {
              outgoing.destroy(new RemoteFailure('blocked'))
              return
            }
            clearTimeout(timer)
            if (body !== undefined) {
              dispatched?.()
              if (budget.header) responseTimer = setTimeout(() => outgoing.destroy(new RemoteFailure('timeout', 'header')), budget.header)
              outgoing.end(body)
            }
          })
        })
        outgoing.once('error', reject)
        if (body === undefined) outgoing.end()
      })
    } catch (error) {
      if (deadline.aborted || connection.signal.aborted) throw new RemoteFailure('timeout', deadline.aborted ? 'total' : 'connect')
      if (error instanceof RemoteFailure) throw error
      throw new RemoteFailure(failureState(error))
    } finally {
      clearTimeout(timer)
      clearTimeout(responseTimer)
    }
  }

  return {
    async inferenceHealth(baseUrl: string, signal: AbortSignal) {
      return (await exchange('inference', baseUrl, '/api/version', signal, { total: timeoutMs }, 8192, decodeBody)).value
    },
    async multimodalHealth(baseUrl: string, signal: AbortSignal) {
      return (await exchange('multimodal', baseUrl, '/health', signal, { total: timeoutMs }, 8192, decodeBody)).value
    },
    async multimodal<T>(baseUrl: string, value: object, signal: AbortSignal, consume: BodyReader<T>, dispatched: () => void) {
      const body = JSON.stringify(value)
      if (Buffer.byteLength(body) > 6 * 1024 * 1024) throw new RemoteFailure('blocked')
      return (await exchange('multimodal', baseUrl, '/v1/embeddings', signal,
        { total: 120000, connect: 2000, header: 110000, idle: 5000 }, 65536, consume, body, dispatched,
        { statuses: [200], localOnly: true, contentType: 'application/json' })).value
    },
    comfy<T>(baseUrl: string, operation:
      { name: 'health' } | { name: 'submit'; prompt: Record<string, unknown> } |
      { name: 'history'; id: string } | { name: 'image'; filename: string; id: string },
      signal: AbortSignal, consume: BodyReader<T>) {
      const identifier = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
      if ('id' in operation && !identifier.test(operation.id)) throw new RemoteFailure('blocked')
      let path = '/system_stats'
      let body: string | undefined
      if (operation.name === 'submit') {
        body = JSON.stringify(operation.prompt)
        if (Buffer.byteLength(body) > 16384) throw new RemoteFailure('blocked')
        path = '/prompt'
      } else if (operation.name === 'history') path = '/history/' + operation.id
      else if (operation.name === 'image') {
        const prefix = 'harness_' + operation.id.replaceAll('-', '') + '_'
        if (!operation.filename.startsWith(prefix) || !/^\d{5,9}_\.png$/.test(operation.filename.slice(prefix.length))) {
          throw new RemoteFailure('blocked')
        }
        path = '/view?' + new URLSearchParams({ filename: operation.filename, type: 'output' })
      }
      const image = operation.name === 'image'
      return exchange('comfy', baseUrl, path, signal, { total: 5000, connect: 1800, idle: 3000 },
        image ? 4 * limitBytes : limitBytes, consume, body, undefined,
        { statuses: [200], localOnly: true, contentType: image ? 'image/png' : 'application/json',
          headers: image ? { Accept: 'image/png' } : undefined })
    },
    async read(baseUrl: string, operation: ReadOperation, parent: AbortSignal) {
      return (await exchange(operation === 'metrics' ? 'telemetry' : 'ollama', baseUrl, operations[operation], parent,
        { total: timeoutMs }, limitBytes, decodeBody)).value
    },
    async infer<T>(
      baseUrl: string, operation: InferenceOperation, payload: object, signal: AbortSignal,
      budget: RequestBudget, consume: BodyReader<T>, dispatched: () => void, localOnly = false,
    ) {
      if ('keep_alive' in payload && !policy.ruleFor('inference', baseUrl)?.residency) throw new RemoteFailure('blocked')
      return (await exchange('inference', baseUrl, operations[operation], signal, budget, 4 * limitBytes,
        consume, JSON.stringify(payload), dispatched, { statuses: [200], localOnly })).value
    },
    speech<T>(baseUrl: string, operation: 'health' | 'capabilities' | 'stt' | 'tts', signal: AbortSignal,
      budget: number, consume: BodyReader<T>, body?: Buffer | string) {
      return exchange('speech', baseUrl, '/' + operation, signal, { total: budget, connect: 2000 }, 8 * limitBytes,
        consume, body, undefined, { bridge: true, contentType: operation === 'tts' ? 'audio/wav' : 'application/json', statuses: [200, 400, 413, 415, 422, 429, 500, 502, 503, 504],
          headers: operation === 'stt' ? { 'Content-Type': 'audio/wav' } : operation === 'tts' ? { Accept: 'audio/wav' } : undefined })
    },
    hermes<T>(baseUrl: string, operation: HermesOperation, signal: AbortSignal, consume: BodyReader<T>,
      options: { id?: string; cursor?: string; submit?: { input: string; key: string; delegation: string; instructions?: string; manifest?: ToolManifest } } = {},
    ) {
      let path: string
      let body: string | undefined
      const headers: Record<string, string> = {}
      let statuses = [200]
      switch (operation) {
        case 'models':
        case 'capabilities':
        case 'toolsets':
          path = `/v1/${operation}`
          break
        case 'submit':
          if (!options.submit || !runtimeId.test(options.submit.key) || !/^[a-f0-9]{64}$/.test(options.submit.delegation)) {
            throw new RemoteFailure('blocked')
          }
          path = '/v1/runs'
          const { input, instructions, manifest } = options.submit
          if (instructions && (instructions.length > 4096 || Buffer.byteLength(instructions) > 8192)) throw new RemoteFailure('blocked')
          if (Array.isArray(manifest) && (manifest.length > 8 || Buffer.byteLength(JSON.stringify(manifest)) > 12288) ||
              manifest && !Array.isArray(manifest) && (manifest.payload.length > 23500 || manifest.signature.length !== 86)) throw new RemoteFailure('blocked')
          body = JSON.stringify({ input, ...(instructions ? { instructions } : {}),
            ...(manifest ? { tool_manifest: Array.isArray(manifest) ? { version: 1, tools: manifest } : manifest } : {}) })
          headers['Idempotency-Key'] = options.submit.key
          headers['X-Harness-Delegation'] = options.submit.delegation
          statuses = [202, 409, 429]
          break
        case 'status':
        case 'events':
        case 'stop':
        case 'cancel':
          if (!options.id || !runtimeId.test(options.id)) throw new RemoteFailure('blocked')
          path = `/v1/runs/${options.id}`
          if (operation !== 'status') path += `/${operation}`
          if (operation === 'status') statuses = [200, 404]
          if (operation === 'stop' || operation === 'cancel') {
            body = '{}'
            statuses = [200, 202, 204, 404, 409, 429]
          }
          if (operation === 'events' && options.cursor && runtimeId.test(options.cursor)) {
            headers['Last-Event-ID'] = options.cursor
          }
          break
      }
      const total = operation === 'submit' ? 35000 : 5000
      return exchange('hermes', baseUrl, path, signal, { total, connect: 2000 }, limitBytes, consume, body,
        undefined, { headers, statuses, sse: operation === 'events' })
    },
  }
}

async function* bounded(response: IncomingMessage, limit: number) {
  let total = 0
  for await (const chunk of response as AsyncIterable<Buffer>) {
    total += chunk.byteLength
    if (total > limit) throw new RemoteFailure('invalid_response')
    yield chunk
  }
}

export async function decodeBody(body: AsyncIterable<Buffer>) {
  try {
    const chunks: Buffer[] = []
    for await (const chunk of body) chunks.push(chunk)
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
  } catch (error) {
    if (error instanceof TypeError) throw new RemoteFailure('invalid_response')
    throw error
  }
}

export type TargetClient = ReturnType<typeof createTargetClient>
