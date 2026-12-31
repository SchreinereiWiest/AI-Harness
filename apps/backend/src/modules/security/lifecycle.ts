import { execFile } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Database } from '../../db/client.js'
import { log } from '../../logging.js'
import { createConnectors } from '../integrations/connectors.js'
import { storedAppConfig } from '../integrations/deployment.js'
import { rotateTrading } from './pairing/trading.js'
import { pairDesign } from './pairing/design.js'
import { appKinds, managedAppSecrets, managedAppTarget } from '../integrations/registry.js'
import { createAppTransport } from '../integrations/transport.js'
import { audit, conflict, securityBootstrap, unavailable } from './bootstrap.js'
import { vault } from './credentials.js'
import { certificateAuthority } from './pki.js'
import { isCarpentersPaired, rotateCarpenters } from './pairing/carpenters.js'

const run = promisify(execFile)

export async function appClientCertificate(db: Database, id: string, version: number, env = process.env, actor?: string) {
  await securityBootstrap(db, env).installation()
  const identity = await db.serviceIdentity.findUnique({ where: { id, revision: version,
    kind: { in: [...appKinds] }, state: { in: ['PENDING', 'ACTIVE', 'DISABLED'] } },
  include: { credentials: { select: { kind: true, revision: true, revokedAt: true } } } })
  if (!identity) throw conflict()
  if (!env.SECURITY_ISSUER_FILE || env.SECURITY_APP_CERTIFICATES_ENABLED !== '1') throw unavailable()
  if (isCarpentersPaired(identity.config)) return rotateCarpenters(db, id, version, env, actor)
  const app = storedAppConfig.safeParse(identity.config).data
  if (app?.trading) return rotateTrading(db, id, version, env, actor)
  if (app?.design) return pairDesign(db, id, { revision: version }, env, actor, true)
  const target = managedAppTarget(identity, env)
  if (!target.managed?.clientTls || ['DESIGN', 'TRADING'].includes(target.type)) throw conflict()
  const latest = await db.serviceCertificate.findFirst({ where: { serviceId: id, role: 'APP_CLIENT', state: 'CURRENT' } })
  if (latest && latest.expiresAt.getTime() - Date.now() >
    Math.min(8 * 3600000, (latest.expiresAt.getTime() - latest.validFrom.getTime()) / 3)) throw conflict()
  const issuer = certificateAuthority(env)
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const staging = await mkdtemp(join(tmpdir(), 'harness-app-csr-'))
  let issued
  try {
    const file = join(staging, 'key.pem')
    await writeFile(file, key, { mode: 0o600 })
    const { stdout } = await run('openssl', ['req', '-new', '-key', file, '-subj', '/CN=harness-app-client'],
      { timeout: 3000, maxBuffer: 32000 })
    issued = await issuer.sign('APP_CLIENT', 'app-' + identity.id + '.' + issuer.identityDomain, stdout)
  } finally { await rm(staging, { recursive: true, force: true }) }
  const credentials = { key, certificate: issued.certificate }
  const verify = identity.state === 'ACTIVE' && identity.testedRevision === identity.revision
  if (verify) {
    const resolve = managedAppSecrets(db, env)
    const connectors = createConnectors(createAppTransport(env, undefined, candidate => resolve(candidate, credentials)))
    const scopes = await connectors.probe(target, AbortSignal.timeout(target.timeoutMs + 500))
    const app = await db.appIntegration.findMany({ where: { targetRef: identity.ref, enabled: true, drain: false,
      status: { in: ['TEST_READY', 'LIVE_READY'] } }, select: { scopes: true } })
    if (!scopes.length || app.some(entry => entry.scopes.some(scope => !scopes.includes(scope)))) throw conflict()
  }
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215906)`
    const row = await tx.serviceIdentity.findUnique({ where: { id, revision: version, state: identity.state } })
    if (!row || row.testedRevision !== identity.testedRevision || row.epoch !== identity.epoch) throw conflict()
    // Leaving the previous public metadata available makes the cutover and recovery auditable.
    if (latest) await tx.serviceCertificate.updateMany({ where: { fingerprint: latest.fingerprint, state: 'CURRENT' },
      data: { state: 'PREVIOUS', retireAt: new Date(Date.now() + 120000) } })
    const previous = identity.credentials.find(item => item.kind === 'TLS_CLIENT_KEY')
    await vault(tx, env).write(row, { kind: 'TLS_CLIENT_KEY', revision: previous?.revision ?? 0,
      value: JSON.stringify(credentials), expiresAt: issued.expiresAt.toISOString() }, actor)
    const cert = await tx.serviceCertificate.create({ data: { ...issued, serviceId: id, epoch: row.epoch, state: 'CURRENT' },
      select: { fingerprint: true, expiresAt: true, role: true, state: true } })
    await tx.serviceIdentity.update({ where: { id }, data: { revision: { increment: 1 },
      testedRevision: verify ? version + 1 : null, ...(verify ? { testedAt: new Date(), testStatus: 'VERIFIED' } : {}) } })
    await audit(tx, 'APP_CERTIFICATE_ISSUED', id, version + 1, actor)
    return cert
  })
}

export function startCertificateLifecycle(db: Database, env = process.env) {
  let pulse: Promise<void> | undefined
  let timer: NodeJS.Timeout | undefined
  const retry = new Map<string, number>()
  if (env.SECURITY_APP_CERTIFICATES_ENABLED === '1') timer = setInterval(() => {
    pulse ??= (async () => {
      const due = await db.serviceCertificate.findMany({ where: { role: { in: ['APP_CLIENT', 'CP_APP_CLIENT', 'DESIGN_APP_CLIENT', 'TRADING_APP_CLIENT'] }, state: 'CURRENT',
        service: { kind: { in: [...appKinds] }, state: 'ACTIVE' }, expiresAt: { lte: new Date(Date.now() + 8 * 3600000) } },
      select: { serviceId: true, validFrom: true, expiresAt: true, service: { select: { revision: true } } },
      orderBy: { expiresAt: 'asc' }, take: 16 })
      for (const row of due) {
        const now = Date.now()
        if ((retry.get(row.serviceId) ?? 0) > now ||
            row.expiresAt.getTime() - now > (row.expiresAt.getTime() - row.validFrom.getTime()) / 3) continue
        try {
          await appClientCertificate(db, row.serviceId, row.service.revision, env)
          retry.delete(row.serviceId)
        } catch {
          retry.set(row.serviceId, now + 5 * 60000)
          log('error', 'app_certificate_renewal_failed', { serviceId: row.serviceId })
        }
      }
    })().catch(() => log('error', 'app_certificate_lifecycle_failed')).finally(() => { pulse = undefined })
  }, 60000).unref()
  return async () => {
    clearInterval(timer)
    await pulse
  }
}
