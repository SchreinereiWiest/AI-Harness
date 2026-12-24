import { Resolver } from 'node:dns/promises'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import type { ServiceState } from '@ai-harness/shared'
import type { TargetPolicy, TargetService } from './policy.js'

type FailureState = Extract<ServiceState, 'unreachable' | 'timeout' | 'unauthorized' | 'invalid_response' | 'blocked'>

export class RemoteFailure extends Error {
  constructor(public readonly state: FailureState) {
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
type RequestBudget = { total: number; connect?: number; idle?: number }

export function createTargetClient(policy: TargetPolicy, timeoutMs: number, resolve: ResolveTarget = resolveTarget) {
  async function exchange<T>(
    service: TargetService, baseUrl: string, operation: keyof typeof operations, parent: AbortSignal,
    budget: RequestBudget, limit: number, consume: BodyReader<T>, body?: string, dispatched?: () => void,
  ) {
    const target = policy.ruleFor(service, baseUrl)
    if (!target || (service === 'inference' && (target.url.protocol !== 'https:' || !target.token))) {
      throw new RemoteFailure('blocked')
    }

    const deadline = AbortSignal.timeout(budget.total)
    const connection = new AbortController()
    const timer = budget.connect ? setTimeout(() => connection.abort(), budget.connect) : undefined
    const signal = AbortSignal.any([parent, deadline, connection.signal])
    try {
      const addresses = isIP(target.hostname) ? [target.hostname] : await resolve(target.hostname, signal)
      signal.throwIfAborted()
      if (addresses.length === 0) throw new RemoteFailure('unreachable')
      if (!addresses.every((address) => policy.permitsAddress(address, target.addresses))) {
        throw new RemoteFailure('blocked')
      }

      // Die Verbindung nutzt die geprüfte numerische Adresse. TLS prüft den Originalnamen.
      const address = addresses[0]
      const tls = target.url.protocol === 'https:'
      const request = tls ? httpsRequest : httpRequest
      return await new Promise<T>((resolveBody, reject) => {
        const outgoing = request({
          hostname: address,
          port: target.url.port || (tls ? 443 : 80),
          path: target.prefix + operations[operation],
          method: body === undefined ? 'GET' : 'POST',
          servername: tls && !isIP(target.hostname) ? target.hostname : undefined,
          rejectUnauthorized: true,
          agent: false,
          signal,
          headers: {
            Host: target.url.host,
            Accept: operation === 'metrics' ? 'text/plain; version=0.0.4' :
              operation === 'chat' ? 'application/x-ndjson' : 'application/json',
            ...(body === undefined ? {} : {
              'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
            }),
            ...(target.token ? { Authorization: `Bearer ${target.token}` } : {}),
          },
        }, async (response) => {
          try {
            const status = response.statusCode ?? 0
            if (status === 401 || status === 403) throw new RemoteFailure('unauthorized')
            if (status >= 500) throw new RemoteFailure('unreachable')
            if (status !== 200 || Number(response.headers['content-length']) > limit) {
              throw new RemoteFailure('invalid_response')
            }
            resolveBody(await consume(bounded(response, limit)))
          } catch (error) {
            reject(error)
            response.destroy()
          }
        })
        if (budget.idle) outgoing.setTimeout(budget.idle, () => outgoing.destroy(new RemoteFailure('timeout')))
        outgoing.once('socket', (socket) => {
          socket.once(tls ? 'secureConnect' : 'connect', () => {
            if (normalizedIp(socket.remoteAddress) !== normalizedIp(address)) {
              outgoing.destroy(new RemoteFailure('blocked'))
              return
            }
            clearTimeout(timer)
            if (body !== undefined) {
              dispatched?.()
              outgoing.end(body)
            }
          })
        })
        outgoing.once('error', reject)
        if (body === undefined) outgoing.end()
      })
    } catch (error) {
      if (deadline.aborted || connection.signal.aborted) throw new RemoteFailure('timeout')
      throw new RemoteFailure(failureState(error))
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    read(baseUrl: string, operation: ReadOperation, parent: AbortSignal) {
      return exchange(operation === 'metrics' ? 'telemetry' : 'ollama', baseUrl, operation, parent,
        { total: timeoutMs }, limitBytes, decodeBody)
    },
    infer<T>(
      baseUrl: string, operation: InferenceOperation, payload: object, signal: AbortSignal,
      budget: Required<RequestBudget>, consume: BodyReader<T>, dispatched: () => void,
    ) {
      return exchange('inference', baseUrl, operation, signal, budget, 4 * limitBytes,
        consume, JSON.stringify(payload), dispatched)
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
