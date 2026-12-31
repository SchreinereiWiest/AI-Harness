import { randomBytes, randomUUID, timingSafeEqual, verify, type X509Certificate } from 'node:crypto'
import { TLSSocket } from 'node:tls'
import { Router, json as body, type Request } from 'express'
import { rateLimit } from 'express-rate-limit'
import { z } from 'zod'
import type { Database } from '../../db/client.js'
import { ApiError } from '../../http/errors.js'
import { audit, conflict, invalid, securityBootstrap } from '../security/bootstrap.js'
import { vault } from '../security/credentials.js'
import { certFingerprint, certificateAuthority, csrPublicKey, csrSchema, digest } from '../security/pki.js'
import { type Tx } from '../security/pairing/identity.js'
import { computeScopes } from './compute-artifacts.js'

const uuid = z.uuid()
const hex = z.string().regex(/^[a-f0-9]{64}$/)
const secret = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,159}$/)
const scopes = z.array(computeScopes).min(1).max(2).refine(values => new Set(values).size === values.length)
const begin = z.strictObject({
  version: z.literal(1), tenantId: uuid, subject: uuid, peer: id, audience: id,
  purpose: z.literal('design-library-compute'), codeHash: hex, csr: csrSchema, scopes, projectIds: z.tuple([uuid]),
  previousPairingId: uuid.nullable(),
})
const exchange = z.strictObject({ version: z.literal(1), exchangeId: uuid, code: secret,
  proof: z.string().regex(/^[A-Za-z0-9_-]{86}$/) })
const revoke = z.strictObject({ version: z.literal(1), pairingId: uuid })
const delivery = z.object({ generation: z.number().int().positive(), token: secret })
const issuerRole = 'APP_COMPUTE_CLIENT'
const deliveryKind = 'APP_COMPUTE_DELIVERY'
const tenMinutes = 600_000
const forbidden = () => new ApiError(403, 'APP_COMPUTE_PAIRING_DENIED', 'The compute pairing identity or approval is unavailable.')
const missing = () => new ApiError(404, 'APP_COMPUTE_PAIRING_UNAVAILABLE', 'The compute pairing is unavailable.')
const exactScopes = (first: string[], second: string[]) => [...first].sort().join() === [...second].sort().join()
const random = () => randomBytes(32).toString('base64url')

export function computePeer(req: Request) {
  if (!(req.socket instanceof TLSSocket) || !req.socket.authorized || req.headersDistinct.origin ||
      req.headersDistinct.cookie || req.get('Sec-Fetch-Site') || req.originalUrl.includes('?') ||
      (req.headersDistinct.authorization?.length ?? 0) > 1) throw forbidden()
  const certificate = req.socket.getPeerX509Certificate()
  if (!certificate || certificate.ca || certificate.validFromDate > new Date() || certificate.validToDate <= new Date() ||
      !certificate.keyUsage?.includes('1.3.6.1.5.5.7.3.2')) throw forbidden()
  return certificate
}
const bootstrapSan = (tenant: string) => 'URI:urn:harness:app-compute-bootstrap:' + tenant
const generationSan = (serviceId: string) => 'URI:urn:harness:app-compute:' + serviceId
const token = (req: Request) => /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.get('Authorization') ?? '')?.[1]

async function activeCredential(db: Pick<Database, 'appComputeGeneration'>, req: Request, cert: X509Certificate, serviceId?: string) {
  const bearer = token(req)
  if (!bearer) return null
  const hash = digest(bearer)
  const principal = await db.appComputeGeneration.findUnique({ where: { tokenHash: hash }, include: { pairing: { include: { service: true } } } })
  if (!principal || serviceId && principal.serviceId !== serviceId || principal.fingerprint !== certFingerprint(cert) ||
      cert.subjectAltName !== generationSan(principal.serviceId) || principal.expiresAt <= new Date() ||
      principal.state !== 'CURRENT' && principal.state !== 'STAGED') return null
  const service = principal.pairing.service
  if (service.state !== 'ACTIVE' || service.revision !== service.testedRevision) return null
  return principal
}

function lockPairing(tx: Tx, service: string) {
  return tx.$queryRaw`SELECT id FROM "ServiceIdentity" WHERE id = ${service}::uuid FOR UPDATE`
}

async function enroll(db: Database, req: Request, cert: X509Certificate, input: z.infer<typeof begin>, audience: string, env: NodeJS.ProcessEnv) {
  const rotation = Boolean(input.previousPairingId)
  if (input.audience !== audience || !rotation && (token(req) || cert.subjectAltName !== bootstrapSan(input.tenantId))) throw forbidden()
  const pub = await csrPublicKey(input.csr)
  if (pub.asymmetricKeyType !== 'ed25519' || pub.equals(cert.publicKey)) throw invalid()
  const fingerprint = digest(pub.export({ type: 'spki', format: 'der' }))
  const peerCert = certFingerprint(cert)
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215906)`
    const installation = await securityBootstrap(tx, env).installation()
    if (installation.computeSource !== 'MANAGED') throw forbidden()
    const binding = { tenant: input.tenantId, project: input.projectIds[0], audience, subject: input.subject, peer: input.peer }
    let pairing = await tx.appComputePairing.findUnique({ where: { tenant_subject_project_peer_audience: binding }, include: { service: true } })
    if (!pairing) {
      if (rotation || await tx.appComputePairing.count({ where: { service: { state: { not: 'REVOKED' } } } }) >= 128 ||
          await tx.appComputePairing.count({ where: { bootstrap: peerCert, service: { state: 'PENDING' } } }) >= 4) throw forbidden()
      const serviceId = randomUUID()
      await tx.serviceIdentity.create({ data: { id: serviceId, ref: 'compute-' + serviceId, kind: issuerRole, zone: 'app-compute',
        tenant: input.tenantId, name: 'Design Suite compute', testStatus: 'COMPUTE_PAIRING_PENDING' } })
      pairing = await tx.appComputePairing.create({ data: { ...binding, serviceId, bootstrap: peerCert, scopes: input.scopes }, include: { service: true } })
      await audit(tx, 'APP_COMPUTE_PAIRING_REQUESTED', serviceId)
    }
    await lockPairing(tx, pairing.serviceId)
    if (['REVOKED', 'DISABLED', 'DRAINING'].includes(pairing.service.state) || !exactScopes(pairing.scopes, input.scopes)) throw forbidden()
    if (rotation) {
      const current = await activeCredential(tx, req, cert, pairing.serviceId)
      if (!current || current.state !== 'CURRENT' || pairing.serviceId !== input.previousPairingId) throw forbidden()
    } else if (pairing.bootstrap !== peerCert || await tx.appComputeGeneration.count({
      where: { serviceId: pairing.serviceId, state: { in: ['CURRENT', 'PREVIOUS'] } },
    })) throw forbidden()
    const existing = await tx.appComputeExchange.findUnique({
      where: { serviceId_codeHash: { serviceId: pairing.serviceId, codeHash: input.codeHash } },
    })
    let row = existing
    if (row) {
      if (row.expiresAt <= new Date() || row.csr !== input.csr || row.peerCert !== peerCert || row.rotation !== rotation) throw conflict()
    } else {
      await tx.appComputeExchange.deleteMany({ where: { serviceId: pairing.serviceId, expiresAt: { lte: new Date() } } })
      if (await tx.appComputeExchange.count({ where: { serviceId: pairing.serviceId } }) >= 4) throw conflict()
      row = await tx.appComputeExchange.create({ data: { serviceId: pairing.serviceId, codeHash: input.codeHash, peerCert,
        csr: input.csr, fingerprint, rotation, nonce: random(), expiresAt: new Date(Date.now() + tenMinutes) } })
    }
    return { version: 1, exchangeId: row.id, pairingId: pairing.serviceId, nonce: row.nonce, fingerprint: row.fingerprint,
      expiresAt: row.expiresAt.toISOString() }
  })
}

async function issue(db: Database, req: Request, cert: X509Certificate, input: z.infer<typeof exchange>, env: NodeJS.ProcessEnv) {
  const found = await db.appComputeExchange.findUnique({ where: { id: input.exchangeId }, select: { serviceId: true } })
  if (!found) throw missing()
  return db.$transaction(async tx => {
    await lockPairing(tx, found.serviceId)
    const install = await securityBootstrap(tx, env).installation()
    if (install.computeSource !== 'MANAGED') throw forbidden()
    const row = await tx.appComputeExchange.findUnique({ where: { id: input.exchangeId }, include: { pairing: { include: { service: true } } } })
    if (!row || row.peerCert !== certFingerprint(cert) || row.expiresAt <= new Date() ||
        !timingSafeEqual(Buffer.from(row.codeHash, 'hex'), Buffer.from(digest(input.code), 'hex'))) throw forbidden()
    const p = row.pairing
    if (row.rotation ? (await activeCredential(tx, req, cert, p.serviceId))?.state !== 'CURRENT'
      : token(req) || p.bootstrap !== row.peerCert || cert.subjectAltName !== bootstrapSan(p.tenant)) throw forbidden()
    const pub = await csrPublicKey(row.csr)
    const transcript = Buffer.from(JSON.stringify(['harness-pairing/v1', 'design-library-compute', p.peer, p.audience, p.tenant,
      p.serviceId, row.id, row.nonce, row.fingerprint, row.expiresAt.toISOString(), row.codeHash,
      [...p.scopes].sort(), [p.project], null, p.subject, row.rotation ? p.serviceId : null]))
    const proof = Buffer.from(input.proof, 'base64url')
    if (proof.toString('base64url') !== input.proof || !verify(null, transcript, pub, proof)) throw forbidden()
    const service = p.service
    if (!p.approvedAt && service.state === 'PENDING') return { version: 1, status: 'PENDING' }
    if (service.state !== 'ACTIVE' || service.revision !== service.testedRevision) throw forbidden()
    const store = vault(tx, env)
    const existing = await tx.appComputeGeneration.findFirst({ where: { serviceId: p.serviceId, state: 'STAGED',
      confirmBy: { gt: new Date() } } })
    let available
    if (existing) {
      if (existing.generation !== row.generation) throw conflict()
      const receipt = delivery.parse(JSON.parse((await store.material(service.id, service.revision, [deliveryKind])).get(deliveryKind)!))
      const signed = await tx.serviceCertificate.findUnique({ where: { fingerprint: existing.fingerprint, state: 'STAGED' } })
      if (!signed || receipt.generation !== existing.generation) throw conflict()
      available = { generation: existing.generation, token: receipt.token, certificate: signed.certificate, expiresAt: existing.expiresAt }
    } else {
      if (row.generation) throw conflict()
      const last = await tx.appComputeGeneration.findFirst({ where: { serviceId: p.serviceId }, orderBy: { generation: 'desc' } })
      if (!row.rotation && last && await tx.appComputeGeneration.count({ where: {
        serviceId: p.serviceId, state: { in: ['CURRENT', 'PREVIOUS'] },
      } })) throw conflict()
      const generation = (last?.generation ?? 0) + 1
      const tokenValue = random()
      const issuer = certificateAuthority(env)
      const signed = await issuer.sign(issuerRole, 'app-' + p.serviceId + '.' + issuer.identityDomain, row.csr,
        'urn:harness:app-compute:' + p.serviceId)
      const confirmBy = new Date(Date.now() + tenMinutes)
      await tx.appComputeGeneration.updateMany({ where: { serviceId: p.serviceId, state: 'STAGED' }, data: { state: 'REVOKED' } })
      await tx.serviceCertificate.updateMany({ where: { serviceId: p.serviceId, role: issuerRole, state: 'STAGED' }, data: { state: 'REVOKED' } })
      await tx.serviceCertificate.create({ data: { ...signed, state: 'STAGED', serviceId: p.serviceId, epoch: service.epoch } })
      await tx.appComputeGeneration.create({ data: { serviceId: p.serviceId, generation, fingerprint: signed.fingerprint, tokenHash: digest(tokenValue),
        state: 'STAGED', expiresAt: signed.expiresAt, confirmBy } })
      await tx.appComputeExchange.update({ where: { id: row.id }, data: { generation } })
      const lastDelivery = await tx.serviceCredential.findUnique({ where: { serviceId_kind: { serviceId: p.serviceId, kind: deliveryKind } } })
      await store.write(service, { kind: deliveryKind, revision: lastDelivery?.revision ?? 0,
        value: JSON.stringify({ generation, token: tokenValue }), expiresAt: confirmBy.toISOString() })
      await audit(tx, 'APP_COMPUTE_CREDENTIAL_STAGED', p.serviceId)
      available = { generation, token: tokenValue, certificate: signed.certificate, expiresAt: signed.expiresAt }
    }
    return { version: 1, status: 'READY', pairingId: p.serviceId, serviceId: p.serviceId, scopes: p.scopes, ...available }
  }, { timeout: 20000 })
}

export async function confirmComputePairing(db: Database, serviceId: string, fingerprint: string, env: NodeJS.ProcessEnv) {
  return db.$transaction(async tx => {
    await lockPairing(tx, serviceId)
    await securityBootstrap(tx, env).installation()
    const next = await tx.appComputeGeneration.findUnique({ where: { fingerprint }, include: { pairing: { include: { service: true } } } })
    if (!next || next.serviceId !== serviceId || next.pairing.service.state !== 'ACTIVE' || next.expiresAt <= new Date()) throw forbidden()
    if (next.state === 'CURRENT') return
    if (next.state !== 'STAGED' || !next.confirmBy || next.confirmBy <= new Date()) throw forbidden()
    const previous = await tx.appComputeGeneration.findFirst({ where: { serviceId, state: 'CURRENT' } })
    await tx.appComputeGeneration.updateMany({ where: { serviceId, state: 'PREVIOUS' }, data: { state: 'REVOKED' } })
    if (previous) {
      const retireAt = new Date(Math.min(+previous.expiresAt, Date.now() + 900_000))
      await tx.appComputeGeneration.update({ where: { fingerprint: previous.fingerprint }, data: { state: 'PREVIOUS', expiresAt: retireAt } })
      await tx.serviceCertificate.update({ where: { fingerprint: previous.fingerprint }, data: { state: 'PREVIOUS', retireAt } })
    }
    await tx.appComputeGeneration.update({ where: { fingerprint }, data: { state: 'CURRENT', confirmBy: null } })
    await tx.serviceCertificate.update({ where: { fingerprint, state: 'STAGED' }, data: { state: 'CURRENT' } })
    const record = await tx.serviceCredential.findUnique({ where: { serviceId_kind: { serviceId, kind: deliveryKind } } })
    if (record && !record.revokedAt) await vault(tx, env).revoke(serviceId, record.id, record.revision)
    await audit(tx, 'APP_COMPUTE_CREDENTIAL_CONFIRMED', serviceId)
  })
}

export async function revokeComputePairing(tx: Tx, serviceId: string, env: NodeJS.ProcessEnv, actor?: string) {
  const now = new Date()
  const pairing = await tx.appComputePairing.findUnique({ where: { serviceId }, include: { service: true } })
  if (!pairing || pairing.service.state === 'REVOKED') return
  await tx.serviceIdentity.update({ where: { id: serviceId }, data: { state: 'REVOKED', epoch: { increment: 1 },
    revision: { increment: 1 }, testedRevision: null, testStatus: null } })
  await tx.appComputeGeneration.updateMany({ where: { serviceId }, data: { state: 'REVOKED' } })
  await tx.serviceCertificate.updateMany({ where: { serviceId }, data: { state: 'REVOKED' } })
  await tx.appComputeArtifactGrant.updateMany({ where: { clientId: pairing.service.ref, closedAt: null },
    data: { closedAt: now, payload: null } })
  const entry = await tx.serviceCredential.findUnique({ where: { serviceId_kind: { serviceId, kind: deliveryKind } } })
  if (entry && !entry.revokedAt) await vault(tx, env).revoke(serviceId, entry.id, entry.revision, actor)
  await audit(tx, 'APP_COMPUTE_PAIRING_REVOKED', serviceId, undefined, actor)
}

export function createComputePairingRouter(db: Database, stopping: () => boolean, env: NodeJS.ProcessEnv) {
  const router = Router({ caseSensitive: true, strict: true })
  router.use((req, res, next) => {
    if (stopping() || env.SECURITY_APP_COMPUTE_PAIRING_ENABLED !== '1' || !id.safeParse(env.APP_COMPUTE_AUDIENCE).success) throw missing()
    res.locals.computePeer = computePeer(req)
    res.set('Cache-Control', 'no-store')
    next()
  }, rateLimit({ windowMs: 60_000, limit: 30, legacyHeaders: false,
    keyGenerator: (_req, res) => certFingerprint(res.locals.computePeer as X509Certificate) }),
  body({ limit: '8kb', inflate: false }))
  router.get('/discovery', async (req, res) => {
    const cert = res.locals.computePeer as X509Certificate
    const tenant = cert.subjectAltName?.split(':').at(-1)
    if (!(tenant && uuid.safeParse(tenant).success && cert.subjectAltName === bootstrapSan(tenant) && !token(req)) &&
        !(await activeCredential(db, req, cert))) throw forbidden()
    res.json({ version: 1, purpose: 'design-library-compute', audience: env.APP_COMPUTE_AUDIENCE, artifactGrants: 1,
      scopes: computeScopes.options })
  })
  router.post('/begin', async (req, res) => {
    const parsed = begin.safeParse(req.body)
    if (!parsed.success) throw invalid()
    res.json(await enroll(db, req, res.locals.computePeer, parsed.data, env.APP_COMPUTE_AUDIENCE!, env))
  })
  router.post('/exchange', async (req, res) => {
    const parsed = exchange.safeParse(req.body)
    if (!parsed.success) throw invalid()
    res.json(await issue(db, req, res.locals.computePeer, parsed.data, env))
  })
  router.post('/revoke', async (req, res) => {
    const parsed = revoke.safeParse(req.body)
    if (!parsed.success) throw invalid()
    const serviceId = parsed.data.pairingId
    const cert = res.locals.computePeer as X509Certificate
    await db.$transaction(async tx => {
      await lockPairing(tx, serviceId)
      await securityBootstrap(tx, env).installation()
      const p = await tx.appComputePairing.findUnique({ where: { serviceId }, include: { service: true } })
      if (!p) throw missing()
      const bearer = token(req)
      const credential = bearer && await tx.appComputeGeneration.findUnique({ where: { tokenHash: digest(bearer) } })
      const sameGeneration = credential && credential.serviceId === serviceId && credential.fingerprint === certFingerprint(cert) &&
        cert.subjectAltName === generationSan(serviceId)
      const bootstrap = !bearer && certFingerprint(cert) === p.bootstrap && cert.subjectAltName === bootstrapSan(p.tenant) &&
        (p.service.state === 'PENDING' || p.service.state === 'REVOKED' ||
          !await tx.appComputeGeneration.count({ where: { serviceId, state: { in: ['CURRENT', 'PREVIOUS'] } } }))
      if (!bootstrap && (!sameGeneration || p.service.state !== 'REVOKED' &&
          (credential.expiresAt <= new Date() || !['CURRENT', 'STAGED', 'PREVIOUS'].includes(credential.state)))) throw forbidden()
      await revokeComputePairing(tx, serviceId, env)
    })
    res.json({ version: 1, status: 'REVOKED' })
  })
  router.use((_req, _res, next) => next(missing()))
  return router
}
