import { createPrivateKey, randomBytes, sign, timingSafeEqual, X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { json, Router, type Request } from 'express'
import { rateLimit } from 'express-rate-limit'
import { TLSSocket } from 'node:tls'
import { z } from 'zod'
import type { NodeDesired } from '@ai-harness/shared'
import { Prisma, type ServiceIdentity } from '../../../generated/prisma/client.js'
import type { Database } from '../../db/client.js'
import { ApiError } from '../../http/errors.js'
import { audit, conflict, invalid, securityBootstrap, unavailable } from '../security/bootstrap.js'
import { vault } from '../security/credentials.js'
import { certificateAuthority, certFingerprint, csrSchema, digest, roles } from '../security/pki.js'

export const heartbeatMaxAge = 150_000
const codeSchema = z.string().regex(/^[\w-]{43}$/)
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/)
const name = z.string().regex(/^[a-zA-Z0-9_.:+-]{1,120}$/)
const inventory = z.strictObject({
  contract: z.literal(1), cpu: z.number().int().min(1).max(8192), ramMiB: z.number().int().min(1).max(100_000_000),
  gpus: z.array(z.strictObject({ id: name, memoryMiB: z.number().int().min(1).max(10_000_000),
    model: z.string().min(1).max(160).optional(), availableMiB: z.number().int().min(0).optional() }).refine(
    gpu => gpu.availableMiB === undefined || gpu.availableMiB <= gpu.memoryMiB)).max(64)
    .refine(rows => new Set(rows.map(row => row.id)).size === rows.length),
  providers: z.array(z.strictObject({ id: name, version: name, ready: z.boolean(),
    bridgePin: name.optional(), toolContract: z.number().int().min(1).max(16).optional() })).max(32)
    .refine(rows => new Set(rows.map(row => row.id)).size === rows.length),
  models: z.array(z.strictObject({ name: z.string().regex(/^[A-Za-z0-9._:/-]{1,256}$/),
    digest: z.string().regex(/^(?:sha256:)?[a-f0-9]{64}$/) })).max(64).optional(),
})
const startSchema = z.strictObject({ version: z.literal(1), code: codeSchema, csrFingerprint: hashSchema })
const claimSchema = startSchema.extend({ challenge: codeSchema, csr: csrSchema })
const renewal = z.strictObject({ version: z.literal(1), csr: csrSchema, role: z.enum(roles) })
const denied = () => new ApiError(403, 'ENROLLMENT_DENIED', 'The enrollment or certificate is unavailable.')

export async function makeExchange(db: Database, id: string, revision: number, actor: string, replace: boolean, env = process.env) {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215906)`
    await securityBootstrap(tx, env).installation()
    if (!env.SECURITY_ENROLLMENT_PORT || !env.SECURITY_ISSUER_FILE) throw unavailable()
    const service = await tx.serviceIdentity.findUnique({ where: { id, revision, kind: 'NODE' } })
    if (!service?.nodeId || (replace ? !['DRAINING', 'DISABLED'].includes(service.state) : service.state !== 'PENDING')) throw conflict()
    if (replace) {
      const [claims, agents] = await Promise.all([
        tx.inferenceJob.count({ where: { nodeId: service.nodeId,
          OR: [{ status: { in: ['RUNNING', 'CANCEL_REQUESTED'] } }, { held: true }] } }),
        tx.agentRun.count({ where: { status: { in: ['RUNNING', 'WAITING_FOR_TOOL', 'WAITING_FOR_APPROVAL', 'CANCEL_REQUESTED'] },
          ...(env.AGENT_RUNTIME_POOL === '1' ? { runtimeNodeId: service.nodeId } : {}) } }),
      ])
      if (claims || agents) throw conflict()
      await tx.serviceIdentity.update({ where: { id }, data: { state: 'PENDING', epoch: { increment: 1 },
        revision: { increment: 1 }, observedAt: null, inventory: Prisma.DbNull } })
      await tx.serviceCertificate.updateMany({ where: { serviceId: id }, data: { state: 'REVOKED' } })
      const providers = await tx.serviceIdentity.findMany({ where: { nodeId: service.nodeId, kind: { startsWith: 'COMPUTE_' },
        state: { not: 'REVOKED' } }, include: { credentials: { select: { kind: true, revision: true } } } })
      for (const provider of providers) {
        const credentials = provider.kind === 'COMPUTE_HERMES' ? ['COMPUTE_BEARER', 'GATEWAY_BEARER'] as const : ['COMPUTE_BEARER'] as const
        for (const kind of credentials) {
          const previous = provider.credentials.find(entry => entry.kind === kind)
          await vault(tx, env).write(provider, { revision: previous?.revision ?? 0, kind,
            value: randomBytes(32).toString(kind === 'GATEWAY_BEARER' ? 'hex' : 'base64url') }, actor)
        }
        await tx.serviceIdentity.update({ where: { id: provider.id }, data: { state: 'PENDING', revision: { increment: 1 },
          epoch: { increment: 1 }, testedRevision: null, testStatus: null } })
      }
    } else if (await tx.serviceCertificate.count({ where: { serviceId: id, epoch: service.epoch } })) throw conflict()
    await tx.serviceExchange.updateMany({ where: { serviceId: id, expiresAt: { gt: new Date() } }, data: { expiresAt: new Date() } })
    const code = randomBytes(32).toString('base64url')
    const expiresAt = new Date(Date.now() + 10 * 60_000)
    const exchange = await tx.serviceExchange.create({ data: { serviceId: id, codeHash: digest(code), expiresAt,
      revision: service.revision + Number(replace), epoch: service.epoch + Number(replace) } })
    await audit(tx, replace ? 'NODE_REENROLLMENT' : 'NODE_ENROLLMENT', id, exchange.revision, actor)
    return { id: exchange.id, code, expiresAt }
  })
}

export function createEnrollment(db: Database, env = process.env) {
  const router = Router()
  const bootstrap = securityBootstrap(db, env)
  const issuer = () => certificateAuthority(env)
  issuer()
  const desiredKey = createPrivateKey(readFileSync(env.SECURITY_DESIRED_KEY_FILE!))
  if (desiredKey.asymmetricKeyType !== 'ed25519') throw unavailable()
  const bodyParser = json({ limit: '18kb' })
  const limit = rateLimit({
    windowMs: 60_000, limit: 30, standardHeaders: false, legacyHeaders: false,
    validate: { xForwardedForHeader: false, forwardedHeader: false },
    handler: (_req, _res, next) => next(new ApiError(429, 'TOO_MANY_ATTEMPTS', 'Try again later.')),
  })
  const authenticatedLimit = rateLimit({
    windowMs: 60_000, limit: 300, standardHeaders: false, legacyHeaders: false,
    validate: { xForwardedForHeader: false, forwardedHeader: false },
    handler: (_req, _res, next) => next(new ApiError(429, 'TOO_MANY_ATTEMPTS', 'Try again later.')),
  })

  async function signed(service: ServiceIdentity) {
    const installation = await bootstrap.installation()
    if (!service.nodeId || service.state === 'REVOKED') throw denied()
    const services = service.state === 'ACTIVE' ? await db.serviceIdentity.findMany({ where: {
      nodeId: service.nodeId, state: { in: ['PENDING', 'ACTIVE'] }, kind: { startsWith: 'COMPUTE_' },
    }, select: { id: true, kind: true, endpoint: true, revision: true }, orderBy: { id: 'asc' } }) : []
    const desired: NodeDesired = { version: 1, installation: installation.id, nodeId: service.nodeId, epoch: service.epoch,
      revision: service.revision, state: service.state, expiresAt: new Date(Date.now() + 120_000).toISOString(),
      services: services.flatMap(row => row.endpoint ? [{ ...row, endpoint: row.endpoint }] : []) }
    const config = Buffer.from(JSON.stringify(desired))
    return { config: config.toString('base64url'), signature: sign(null, config, desiredKey).toString('base64url'), ca: issuer().roots }
  }

  async function prove(req: Request) {
    await bootstrap.installation()
    if (!(req.socket instanceof TLSSocket) || !req.socket.authorized) throw denied()
    const peer = req.socket.getPeerCertificate()
    if (!peer.raw) throw denied()
    const fingerprint = certFingerprint(new X509Certificate(peer.raw))
    const now = new Date()
    const record = await db.serviceCertificate.findFirst({ where: { fingerprint, role: 'NODE_CLIENT',
      expiresAt: { gt: now }, validFrom: { lte: now }, OR: [{ state: { in: ['CURRENT', 'NEXT'] } },
        { state: 'PREVIOUS', retireAt: { gt: now } }] }, include: { service: true } })
    if (!record || record.service.kind !== 'NODE' || record.service.state === 'REVOKED' ||
      record.service.epoch !== record.epoch || !record.service.nodeId) throw denied()
    return record
  }

  router.post('/v1/exchanges/:id/challenge', limit, bodyParser, async (req, res) => {
    await bootstrap.installation()
    const input = startSchema.safeParse(req.body)
    const id = z.uuid().safeParse(req.params.id)
    if (!input.success || !id.success) throw denied()
    const result = await db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215906)`
      const now = new Date()
      const row = await tx.serviceExchange.findUnique({ where: { id: id.data }, include: { service: true } })
      if (!row || row.attempts >= 5 || row.expiresAt <= now || row.claimedAt || row.service.state !== 'PENDING' ||
          row.revision !== row.service.revision || row.epoch !== row.service.epoch) return null
      await tx.serviceExchange.update({ where: { id: row.id }, data: { attempts: { increment: 1 } } })
      if (!timingSafeEqual(Buffer.from(row.codeHash, 'hex'), Buffer.from(digest(input.data.code), 'hex'))) return null
      const challenge = randomBytes(32).toString('base64url')
      await tx.serviceExchange.update({ where: { id: row.id }, data: { challengeHash: digest(challenge),
        challengeUntil: new Date(Math.min(now.getTime() + 90_000, row.expiresAt.getTime())), fingerprint: input.data.csrFingerprint } })
      return challenge
    })
    if (!result) throw denied()
    res.json({ version: 1, challenge: result })
  })

  router.post('/v1/exchanges/:id/claim', limit, bodyParser, async (req, res) => {
    await bootstrap.installation()
    const input = claimSchema.safeParse(req.body)
    const id = z.uuid().safeParse(req.params.id)
    if (!input.success || !id.success || digest(input.data.csr) !== input.data.csrFingerprint) throw denied()
    const row = await db.serviceExchange.findUnique({ where: { id: id.data }, include: { service: true } })
    const now = new Date()
    if (!row || !row.service.nodeId || !row.challengeUntil || row.challengeUntil <= now || row.expiresAt <= now ||
      row.service.state !== 'PENDING' || row.revision !== row.service.revision || row.epoch !== row.service.epoch ||
      row.fingerprint !== input.data.csrFingerprint || row.challengeHash !== digest(input.data.challenge) ||
      !timingSafeEqual(Buffer.from(row.codeHash, 'hex'), Buffer.from(digest(input.data.code), 'hex'))) throw denied()
    let certificate
    if (row.completedAt) {
      // A lost response can be retrieved only within the challenge window and for the original CSR.
      certificate = await db.serviceCertificate.findFirstOrThrow({ where: { serviceId: row.serviceId, epoch: row.epoch, role: 'NODE_CLIENT', state: 'CURRENT' } })
    } else {
      const locked = await db.serviceExchange.updateMany({ where: { id: row.id, challengeHash: row.challengeHash, completedAt: null,
        expiresAt: { gt: now }, OR: [{ claimedAt: null }, { claimedAt: { lt: new Date(now.getTime() - 15000) } }] }, data: { claimedAt: now } })
      if (!locked.count) throw conflict()
      try {
        const authority = issuer()
        const issued = await authority.sign('NODE_CLIENT', row.service.nodeId + '.' + authority.identityDomain, input.data.csr)
        certificate = await db.$transaction(async tx => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215906)`
          const changed = await tx.serviceExchange.updateMany({ where: { id: row.id, claimedAt: now, completedAt: null,
            expiresAt: { gt: new Date() }, service: { revision: row.revision, epoch: row.epoch, state: 'PENDING' } }, data: { completedAt: new Date() } })
          if (!changed.count) throw conflict()
          const created = await tx.serviceCertificate.create({ data: { ...issued, serviceId: row.serviceId, epoch: row.epoch, state: 'CURRENT' } })
          await audit(tx, 'NODE_ENROLLED', row.serviceId, row.revision)
          return created
        })
      } catch (error) {
        await db.serviceExchange.updateMany({ where: { id: row.id, claimedAt: now, completedAt: null }, data: { claimedAt: null } })
        throw error
      }
    }
    res.json({ version: 1, nodeId: row.service.nodeId, epoch: row.epoch,
      client: { certificate: certificate.certificate, expiresAt: certificate.expiresAt, fingerprint: certificate.fingerprint },
      ...await signed(row.service) })
  })

  router.post('/v1/heartbeat', authenticatedLimit, bodyParser, async (req, res) => {
    const record = await prove(req)
    const parsed = inventory.safeParse(req.body)
    if (!parsed.success) throw invalid()
    const now = new Date()
    const service = await db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215906)`
      const current = await tx.serviceCertificate.findUnique({ where: { fingerprint: record.fingerprint },
        include: { service: true } })
      if (!current || current.service.epoch !== current.epoch || current.service.state === 'REVOKED' ||
          current.state === 'REVOKED' || current.state === 'PREVIOUS' && (!current.retireAt || current.retireAt <= now)) throw denied()
      if (current.state === 'NEXT') {
        await tx.serviceCertificate.updateMany({ where: { serviceId: record.serviceId, role: 'NODE_CLIENT', state: 'CURRENT' },
          data: { state: 'PREVIOUS', retireAt: new Date(now.getTime() + 120_000) } })
        await tx.serviceCertificate.update({ where: { fingerprint: record.fingerprint }, data: { state: 'CURRENT' } })
        await audit(tx, 'CERTIFICATE_CONFIRMED', record.serviceId, current.service.revision)
      }
      return tx.serviceIdentity.update({ where: { id: record.serviceId }, data: { inventory: parsed.data, observedAt: now } })
    })
    res.json(await signed(service))
  })

  router.post('/v1/services/:id/credential', authenticatedLimit, bodyParser, async (req, res) => {
    const record = await prove(req)
    const input = z.strictObject({ version: z.literal(1), revision: z.number().int().positive() }).safeParse(req.body)
    const id = z.uuid().safeParse(req.params.id)
    if (!input.success || !id.success || record.service.state !== 'ACTIVE' || record.state !== 'CURRENT') throw denied()
    const match = await db.serviceIdentity.findFirst({ where: { id: id.data, revision: input.data.revision,
      nodeId: record.service.nodeId, zone: record.service.zone, tenant: record.service.tenant,
      state: { in: ['PENDING', 'ACTIVE'] }, kind: { startsWith: 'COMPUTE_' } } })
    if (!match) throw denied()
    const hermes = match.kind === 'COMPUTE_HERMES'
    const data = await vault(db, env).material(match.id, match.revision, hermes ? ['COMPUTE_BEARER', 'GATEWAY_BEARER'] : ['COMPUTE_BEARER'], true)
    res.json({ version: 1, revision: match.revision, token: data.get('COMPUTE_BEARER'),
      ...(hermes ? { gatewayToken: data.get('GATEWAY_BEARER') } : {}) })
  })

  router.post('/v1/certificates', authenticatedLimit, bodyParser, async (req, res) => {
    const record = await prove(req)
    const input = renewal.safeParse(req.body)
    if (!input.success || record.state !== 'CURRENT' || ['DRAINING', 'DISABLED'].includes(record.service.state)) throw denied()
    if (input.data.role !== 'NODE_CLIENT' && record.service.state !== 'ACTIVE') throw denied()
    if (input.data.role === 'GATEWAY_CLIENT' && !await db.serviceIdentity.count({ where: {
      kind: 'COMPUTE_HERMES', nodeId: record.service.nodeId, state: { in: ['PENDING', 'ACTIVE'] },
    } })) throw denied()
    const name = input.data.role === 'GATEWAY_CLIENT' ? 'gateway-' + record.name : input.data.role === 'NODE_CLIENT' ? record.name : input.data.role === 'RELAY_SERVER'
      ? '127.0.0.1' : URL.parse(record.service.endpoint ?? '')?.hostname
    if (!name) throw denied()
    const requestHash = digest(input.data.csr)
    const existing = await db.serviceCertificate.findFirst({ where: { serviceId: record.serviceId, epoch: record.epoch,
      role: input.data.role, requestHash, state: { in: ['CURRENT', 'NEXT'] }, expiresAt: { gt: new Date() } } })
    if (existing) {
      res.json({ certificate: existing.certificate, expiresAt: existing.expiresAt, fingerprint: existing.fingerprint })
      return
    }
    const current = await db.serviceCertificate.findFirst({ where: { serviceId: record.serviceId, role: input.data.role, state: 'CURRENT' } })
    if (current && current.expiresAt.getTime() - Date.now() >
      Math.min(8 * 3600_000, (current.expiresAt.getTime() - current.validFrom.getTime()) / 3)) throw conflict()
    const issued = await issuer().sign(input.data.role, name, input.data.csr)
    const certificate = await db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215906)`
      const service = await tx.serviceIdentity.findUnique({ where: { id: record.serviceId } })
      const previous = await tx.serviceCertificate.findFirst({ where: { serviceId: record.serviceId, role: input.data.role,
        state: { in: ['CURRENT', 'NEXT'] } }, orderBy: { createdAt: 'desc' } })
      if (!service || service.revision !== record.service.revision || service.epoch !== record.epoch ||
          (previous?.fingerprint !== current?.fingerprint && previous && previous.expiresAt > new Date())) throw conflict()
      if (previous?.state === 'NEXT') await tx.serviceCertificate.update({ where: { fingerprint: previous.fingerprint }, data: { state: 'REVOKED' } })
      if (input.data.role !== 'NODE_CLIENT' && current) await tx.serviceCertificate.update({
        where: { fingerprint: current.fingerprint }, data: { state: 'PREVIOUS', retireAt: new Date(Date.now() + 120_000) },
      })
      const next = await tx.serviceCertificate.create({ data: { ...issued, requestHash, serviceId: service.id, epoch: service.epoch,
        state: input.data.role === 'NODE_CLIENT' ? 'NEXT' : 'CURRENT' } })
      await audit(tx, 'CERTIFICATE_ISSUED', service.id, service.revision)
      return next
    })
    res.json({ certificate: certificate.certificate, expiresAt: certificate.expiresAt, fingerprint: certificate.fingerprint })
  })
  return router
}
