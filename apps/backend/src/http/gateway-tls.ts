import { createHash, createPrivateKey, X509Certificate } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { RequestListener } from 'node:http'
import { createServer } from 'node:https'
import { isIP } from 'node:net'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { log } from '../logging.js'

const file = z.string().trim().max(4096).refine((value) => isAbsolute(value) && !value.includes('\0'))
const configuration = z.object({
  AGENT_GATEWAY_TLS_HOST: z.string().trim().refine((value) => isIP(value) !== 0).default('0.0.0.0'),
  AGENT_GATEWAY_TLS_PORT: z.string().regex(/^[1-9]\d{0,4}$/).default('5443')
    .transform(Number).pipe(z.number().max(65535)),
  AGENT_GATEWAY_TLS_CERT_FILE: file,
  AGENT_GATEWAY_TLS_KEY_FILE: file,
  AGENT_GATEWAY_CLIENT_CA_FILE: file.optional(),
})

export function readGatewayTlsConfig(apiPort: number, env: NodeJS.ProcessEnv = process.env) {
  const parsed = configuration.safeParse(env)
  if (!parsed.success) {
    const keys = parsed.error.issues.map((issue) => issue.path.join('.'))
    throw new Error('Invalid or missing configuration: ' + keys.join(', '))
  }
  const port = parsed.data.AGENT_GATEWAY_TLS_PORT
  const certFile = parsed.data.AGENT_GATEWAY_TLS_CERT_FILE
  const keyFile = parsed.data.AGENT_GATEWAY_TLS_KEY_FILE
  if (port === apiPort) throw new Error('Invalid or missing configuration: AGENT_GATEWAY_TLS_PORT must differ from PORT')
  if (certFile === keyFile) throw new Error('Invalid or missing configuration: AGENT_GATEWAY_TLS_CERT_FILE and AGENT_GATEWAY_TLS_KEY_FILE must differ')
  const clientCaFile = env.AGENT_RUNTIME_POOL === '1' ? parsed.data.AGENT_GATEWAY_CLIENT_CA_FILE : undefined
  if (env.AGENT_RUNTIME_POOL === '1' && !clientCaFile) throw new Error('Invalid or missing configuration: AGENT_GATEWAY_CLIENT_CA_FILE')
  return { host: parsed.data.AGENT_GATEWAY_TLS_HOST, port, certFile, keyFile, clientCaFile }
}

export type GatewayTlsConfig = ReturnType<typeof readGatewayTlsConfig>
type Failure = 'files_unavailable' | 'certificate_invalid' | 'certificate_not_yet_valid' | 'certificate_expired' |
  'key_invalid' | 'key_mismatch' | 'chain_invalid' | 'context_invalid'

export class GatewayTlsError extends Error {
  constructor(readonly category: Failure) {
    super('Agent gateway TLS: ' + category)
  }
}

const tlsOptions = { minVersion: 'TLSv1.2' as const }

async function loadMaterial(config: GatewayTlsConfig, now: () => number) {
  let cert: Buffer
  let key: Buffer
  let ca: Buffer | undefined
  try {
    [cert, key, ca] = await Promise.all([readFile(config.certFile), readFile(config.keyFile),
      config.clientCaFile ? readFile(config.clientCaFile) : undefined])
  } catch {
    throw new GatewayTlsError('files_unavailable')
  }
  const pem = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g
  let chain: X509Certificate[]
  try {
    const source = cert.toString('utf8')
    const blocks = source.match(pem)
    if (!blocks || source.replace(pem, '').trim()) throw new Error()
    chain = blocks.map((block) => new X509Certificate(block))
  } catch {
    throw new GatewayTlsError('certificate_invalid')
  }
  const validFrom = Math.max(...chain.map((value) => value.validFromDate.getTime()))
  const expiresAt = Math.min(...chain.map((value) => value.validToDate.getTime()))
  const timestamp = now()
  if (!Number.isFinite(validFrom) || !Number.isFinite(expiresAt)) throw new GatewayTlsError('certificate_invalid')
  if (timestamp >= expiresAt) throw new GatewayTlsError('certificate_expired')
  if (timestamp < validFrom) throw new GatewayTlsError('certificate_not_yet_valid')
  const [leaf] = chain
  try {
    const privateKey = createPrivateKey(key)
    if (!leaf.checkPrivateKey(privateKey)) throw new GatewayTlsError('key_mismatch')
  } catch (error) {
    if (error instanceof GatewayTlsError) throw error
    throw new GatewayTlsError('key_invalid')
  }
  for (let index = 1; index < chain.length; index++) {
    const child = chain[index - 1]
    const issuer = chain[index]
    if (!issuer.ca || !child.checkIssued(issuer) || !child.verify(issuer.publicKey)) {
      throw new GatewayTlsError('chain_invalid')
    }
  }
  return { cert, key, ca, validFrom, expiresAt,
    fingerprint: createHash('sha256').update(cert).update(ca ?? Buffer.alloc(0)).digest('hex') }
}

// Dateipfade werden bei jedem Durchgang erneut geöffnet. Damit folgt der Reload dem atomaren Secret-Wechsel.
export async function createGatewayTlsServer(config: GatewayTlsConfig, listener: RequestListener,
  { intervalMs = 5000, now = Date.now } = {}) {
  const initial = await loadMaterial(config, now)
  const current = ({ validFrom, expiresAt, fingerprint }: typeof initial) => ({ validFrom, expiresAt, fingerprint })
  let active = current(initial)
  let server: ReturnType<typeof createServer>
  try {
    server = createServer({
      ...tlsOptions, cert: initial.cert, key: initial.key, ...(initial.ca ? { ca: initial.ca, requestCert: true, rejectUnauthorized: true } : {}),
      handshakeTimeout: 10_000, headersTimeout: 10_000, requestTimeout: 20_000,
      connectionsCheckingInterval: 1000, keepAliveTimeout: 5000, maxHeaderSize: 16 * 1024,
    }, listener)
  } catch {
    throw new GatewayTlsError('context_invalid')
  }

  let stopped = false
  let pending = false
  let lastFailure: Failure | undefined
  let expired = false
  let nextHandshakeLog = 0
  server.on('tlsClientError', () => {
    const time = now()
    if (time < nextHandshakeLog) return
    nextHandshakeLog = time + 30_000
    log('info', 'agent_gateway_tls_client_error', { category: 'tls_handshake' })
  })

  async function reload() {
    if (stopped || pending) return
    if (!expired && now() >= active.expiresAt) {
      expired = true
      log('error', 'agent_gateway_tls_expired', { category: 'certificate_expired' })
    }
    pending = true
    try {
      const candidate = await loadMaterial(config, now)
      if (stopped) return
      if (candidate.fingerprint !== active.fingerprint) {
        server.setSecureContext({ ...tlsOptions, cert: candidate.cert, key: candidate.key, ca: candidate.ca })
        active = current(candidate)
        expired = false
        log('info', 'agent_gateway_tls_reloaded')
      } else if (lastFailure) {
        log('info', 'agent_gateway_tls_files_restored')
      }
      lastFailure = undefined
    } catch (error) {
      if (stopped) return
      const category = error instanceof GatewayTlsError ? error.category : 'context_invalid'
      if (lastFailure !== category) log('error', 'agent_gateway_tls_reload_rejected', { category })
      lastFailure = category
    } finally {
      pending = false
    }
  }

  const timer = setInterval(() => void reload(), intervalMs).unref()
  return {
    server,
    ready() {
      const timestamp = now()
      return !stopped && server.listening && timestamp >= active.validFrom && timestamp < active.expiresAt
    },
    stopReload() {
      stopped = true
      clearInterval(timer)
    },
  }
}
