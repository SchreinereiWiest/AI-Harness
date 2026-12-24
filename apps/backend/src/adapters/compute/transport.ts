import { Resolver } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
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
} as const

export function createTargetClient(policy: TargetPolicy, timeoutMs: number, resolve: ResolveTarget = resolveTarget) {
  async function read(baseUrl: string, operation: keyof typeof operations, parent: AbortSignal) {
    const service: TargetService = operation === 'metrics' ? 'telemetry' : 'ollama'
    const target = policy.ruleFor(service, baseUrl)
    if (!target) throw new RemoteFailure('blocked')

    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = AbortSignal.any([parent, timeout])
    try {
      const addresses = isIP(target.hostname) ? [target.hostname] : await resolve(target.hostname, signal)
      signal.throwIfAborted()
      if (addresses.length === 0) throw new RemoteFailure('unreachable')
      if (!addresses.every((address) => policy.permitsAddress(address, target.addresses))) {
        throw new RemoteFailure('blocked')
      }

      // Die Verbindung nutzt die geprüfte numerische Adresse. Host-Header und TLS prüfen den Originalnamen.
      const address = addresses[0]
      const tls = target.url.protocol === 'https:'
      const request = tls ? httpsRequest : httpRequest
      return await new Promise<string>((resolveBody, reject) => {
        const outgoing = request({
          hostname: address,
          port: target.url.port || (tls ? 443 : 80),
          path: target.prefix + operations[operation],
          servername: tls && !isIP(target.hostname) ? target.hostname : undefined,
          rejectUnauthorized: true,
          agent: false,
          signal,
          headers: {
            Host: target.url.host,
            Accept: operation === 'metrics' ? 'text/plain; version=0.0.4' : 'application/json',
            ...(target.token ? { Authorization: `Bearer ${target.token}` } : {}),
          },
        }, async (response) => {
          try {
            const status = response.statusCode ?? 0
            if (status === 401 || status === 403) throw new RemoteFailure('unauthorized')
            if (status >= 500) throw new RemoteFailure('unreachable')
            if (status !== 200 || Number(response.headers['content-length']) > limitBytes) {
              // Node folgt hier weder Weiterleitungen noch werden fremde Antwortinhalte weitergegeben.
              throw new RemoteFailure('invalid_response')
            }
            const chunks: Buffer[] = []
            let size = 0
            for await (const chunk of response as AsyncIterable<Buffer>) {
              size += chunk.length
              if (size > limitBytes) throw new RemoteFailure('invalid_response')
              chunks.push(chunk)
            }
            try {
              resolveBody(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)))
            } catch {
              throw new RemoteFailure('invalid_response')
            }
          } catch (error) {
            reject(error)
            response.destroy()
          }
        })
        outgoing.once('socket', (socket) => {
          socket.once(tls ? 'secureConnect' : 'connect', () => {
            if (normalizedIp(socket.remoteAddress) !== normalizedIp(address)) {
              outgoing.destroy(new RemoteFailure('blocked'))
            }
          })
        })
        outgoing.once('error', reject)
        outgoing.end()
      })
    } catch (error) {
      if (timeout.aborted) throw new RemoteFailure('timeout')
      throw new RemoteFailure(failureState(error))
    }
  }

  return { read }
}

export type TargetClient = ReturnType<typeof createTargetClient>
