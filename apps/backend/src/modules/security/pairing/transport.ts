import { lookup } from 'node:dns/promises'
import { request } from 'node:https'
import { ApiError } from '../../../http/errors.js'

export type PairingTarget = { url: URL; address: (ip: string) => boolean }
export type Tls = { key: string; certificate: string }

export function pairingTransport(target: PairingTarget, ca: string, resolve = lookup) {
  return async (path: string, tls: Tls, body?: string, headers: Record<string, string> = {}) => {
    const signal = AbortSignal.timeout(6000)
    let abortLookup: (() => void) | undefined
    try {
      const { url } = target
      const addresses = await Promise.race([
        resolve(url.hostname, { family: 4, all: true }),
        new Promise<never>((_resolve, reject) => {
          abortLookup = () => reject(signal.reason)
          signal.addEventListener('abort', abortLookup, { once: true })
          if (signal.aborted) abortLookup()
        }),
      ])
      const first = addresses[0]
      if (!first || addresses.some(entry => !target.address(entry.address))) throw new ApiError(502, 'APP_PAIRING_RESPONSE', 'The private service returned an invalid response.')
      signal.throwIfAborted()
      return await new Promise<{ status: number; body: unknown }>((accept, reject) => {
        const outgoing = request({ hostname: first.address, servername: url.hostname, port: url.port || 443,
          ca, cert: tls.certificate, key: tls.key, minVersion: 'TLSv1.2', rejectUnauthorized: true,
          signal, agent: false, maxHeaderSize: 8192, method: body === undefined ? 'GET' : 'POST', path,
          headers: { Host: url.host, Accept: 'application/json',
            ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
            ...headers },
        }, async response => {
          try {
            if (response.statusCode === 204) {
              response.resume()
              accept({ status: 204, body: null })
              return
            }
            if (response.headers['content-type']?.split(';')[0] !== 'application/json') throw new ApiError(502, 'APP_PAIRING_RESPONSE', 'The private service returned an invalid response.')
            const data: Buffer[] = []
            let length = 0
            for await (const chunk of response as AsyncIterable<Buffer>) {
              length += chunk.length
              if (length > 32_768) throw new ApiError(502, 'APP_PAIRING_RESPONSE', 'The private service returned an invalid response.')
              data.push(chunk)
            }
            accept({ status: response.statusCode ?? 0, body: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(data))) })
          } catch { response.destroy(); reject(new ApiError(502, 'APP_PAIRING_RESPONSE', 'The private service returned an invalid response.')) }
        })
        outgoing.once('socket', socket => socket.once('secureConnect', () => {
          if (socket.remoteAddress !== first.address) outgoing.destroy(new ApiError(502, 'APP_PAIRING_RESPONSE', 'The private service returned an invalid response.'))
          else outgoing.end(body)
        }))
        outgoing.once('error', reject)
      })
    } catch (error) {
      if (error instanceof ApiError) throw error
      throw new ApiError(503, 'APP_PAIRING_UNAVAILABLE', 'The private application listener is unavailable.')
    } finally {
      if (abortLookup) signal.removeEventListener('abort', abortLookup)
    }
  }

}
