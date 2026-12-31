import { parseBaseUrl } from '../../adapters/compute/policy.js'
import { appClientCertificate } from './lifecycle.js'
import { randomBytes, randomUUID } from 'node:crypto'
import { json, Router } from 'express'
import { z } from 'zod'
import type { Database } from '../../db/client.js'
import { ApiError } from '../../http/errors.js'
import type { createAuth } from '../auth/router.js'
import { makeExchange, heartbeatMaxAge } from '../enrollment/router.js'
import { activateComputeClients, approveComputeInput, approveComputePairing, computeClientFromInput, computeClientInput, importComputeClients, probeComputeClient, putComputeClient } from '../integrations/compute-service.js'
import { revokeComputePairing } from '../integrations/compute-pairing.js'
import { createConnectors } from '../integrations/connectors.js'
import { appScopes, appType } from '../integrations/catalog.js'
import { appDeployment, grantSchema, managedAppConfig, reference, storedAppConfig } from '../integrations/deployment.js'
import { appKinds, importApplications, managedAppDelegation, managedAppSecrets, managedAppTarget } from '../integrations/registry.js'
import { createAppTransport } from '../integrations/transport.js'
import { audit, conflict, invalid, securityBootstrap } from './bootstrap.js'
import { credentialInput, vault } from './credentials.js'
import { computeService, identitySelect, probeCompute } from './identities.js'
import { pairApplication, pairingInput } from './pairing/exchange.js'
import { carpentersPairingInput, pairCarpenters } from './pairing/carpenters.js'
import { designPairingInput, pairDesign } from './pairing/design.js'
import { pairTrading, tradingPairingInput } from './pairing/trading.js'
import { requestProviderRevocation } from './pairing/revoke.js'
import { securityZones, serviceKinds } from './zones.js'

const uuid = z.uuid()
const revision = z.number().int().positive()
const serviceInput = z.strictObject({
  ref: reference, kind: z.enum(serviceKinds), name: z.string().trim().min(1).max(100),
  tenant: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/).default('installation'),
  zone: reference, endpoint: z.string().max(512), nodeId: uuid.optional(), app: managedAppConfig.optional(),
})
const update = z.strictObject({ revision, name: z.string().trim().min(1).max(100), app: managedAppConfig.optional() })
const credential = credentialInput.extend({ serviceRevision: revision })
const action = z.strictObject({ revision, confirm: z.literal(true) })
const grantInput = z.strictObject({ revision: z.number().int().nonnegative(), grant: grantSchema })
function pairedAppConfig(raw: unknown) {
  const app = storedAppConfig.safeParse(raw).data
  return Boolean(app?.cpPairing || app?.design || app?.trading || app?.tradingPairing)
}
const revoked = () => new ApiError(409, 'SERVICE_REVOKED', 'The service identity has been revoked.')

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) throw invalid()
  return result.data
}

export function createSecurityRouter(db: Database, auth: ReturnType<typeof createAuth>, env = process.env) {
  const router = Router()
  const bootstrap = securityBootstrap(db, env)
  router.use(auth.requireSession, auth.requireRole('ADMIN'))
  router.get('/', async (req, res) => {
    const source = await db.securityInstallation.findFirst()
    const ready = Boolean(await bootstrap.installation().then(() => bootstrap.keyring()).catch(() => null))
    const after = req.query.after === undefined ? undefined : BigInt(parse(z.string().regex(/^[1-9][0-9]{0,17}$/), req.query.after))
    const serviceId = req.query.service === undefined ? undefined : parse(uuid, req.query.service)
    const [services, grants, events] = await Promise.all([
      db.serviceIdentity.findMany({ select: identitySelect, orderBy: { ref: 'asc' }, take: 256 }),
      db.serviceGrant.findMany({ orderBy: [{ integrationId: 'asc' }, { ownerId: 'asc' }], take: 512 }),
      db.securityAudit.findMany({ where: { serviceId, ...(after ? { id: { lt: after } } : {}) },
        orderBy: { id: 'desc' }, take: 51 }),
    ])
    const page = events.slice(0, 50)
    res.json({ timestamp: new Date().toISOString(), source: source?.source ?? 'LEGACY', computeSource: source?.computeSource ?? 'LEGACY', revision: source?.revision ?? 0, available: ready,
      issuer: Boolean(env.SECURITY_ISSUER_FILE && env.SECURITY_ENROLLMENT_PORT),
      appIssuer: Boolean(env.SECURITY_ISSUER_FILE && env.SECURITY_APP_CERTIFICATES_ENABLED === '1'), services,
      zones: securityZones(env).summaries, grants, audit: page.map(row => ({ ...row, id: row.id.toString() })),
      nextAudit: events.length > 50 ? page.at(-1)!.id.toString() : null })
  })

  router.use(json({ limit: '34kb' }), auth.limitLogin, auth.requirePassword)
  function write<T>(callback: (tx: Parameters<Parameters<Database['$transaction']>[0]>[0]) => Promise<T>, timeout?: number) {
    return db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215906)`
      await securityBootstrap(tx, env).installation()
      return callback(tx)
    }, timeout ? { timeout } : undefined)
  }

  type Transaction = Parameters<Parameters<Database['$transaction']>[0]>[0]
  async function current(tx: Transaction, id: string, version: number) {
    await tx.$queryRaw`SELECT id FROM "ServiceIdentity" WHERE id = ${id}::uuid FOR UPDATE`
    const row = await tx.serviceIdentity.findUnique({ where: { id, revision: version } })
    if (!row) throw conflict()
    if (row.state === 'REVOKED') throw revoked()
    return row
  }

  async function invalidate(tx: Transaction, row: { kind: string; ref: string; nodeId?: string | null }, bumpNode = true) {
    if (row.kind.startsWith('APP_') && (await tx.securityInstallation.findFirst())?.source === 'MANAGED') {
      await tx.appIntegration.updateMany({ where: { targetRef: row.ref }, data: {
        status: 'UNCHECKED', checkedAt: null, version: { increment: 1 },
      } })
    }
    if (bumpNode && row.kind.startsWith('COMPUTE_') && row.nodeId) await tx.serviceIdentity.updateMany({
      where: { kind: 'NODE', nodeId: row.nodeId, state: 'ACTIVE' }, data: { revision: { increment: 1 } },
    })
  }

  router.post('/services', async (req, res) => {
    const input = parse(serviceInput, req.body)
    const actor = res.locals.user!.id
    const url = input.kind.startsWith('COMPUTE_') ? parseBaseUrl(input.endpoint, computeService(input.kind))?.key : input.endpoint
    if (!url || !input.endpoint.startsWith('https://')) throw invalid()
    const site = securityZones(env).endpoint(input.zone, input.kind, url)
    const isApp = input.kind.startsWith('APP_')
    const isNode = input.kind === 'NODE'
    if (isApp !== Boolean(input.app) || isApp && input.nodeId || isNode && site.url.pathname !== '/' ||
      input.app && input.kind !== 'APP_' + input.app.type) throw invalid()
    const row = await write(async tx => {
      if (await tx.serviceIdentity.count() >= 256) throw invalid()
      const nodeId = isNode ? (input.nodeId ?? randomUUID()) : input.nodeId
      if (isNode) {
        const host = 'https://' + site.url.hostname
        if (await tx.serviceIdentity.count({ where: { kind: 'NODE', OR: [
          { nodeId }, { endpoint: host }, { endpoint: { startsWith: host + ':' } },
        ] } })) throw conflict()
      }
      if (isNode && input.nodeId && !await tx.computeNode.findUnique({ where: { id: input.nodeId } })) throw invalid()
      if (!isApp && !isNode) {
        const node = await tx.serviceIdentity.findFirst({ where: { kind: 'NODE', nodeId, zone: input.zone, state: { not: 'REVOKED' } } })
        if (!nodeId || !node?.endpoint || URL.parse(node.endpoint)?.hostname !== site.url.hostname || node.tenant !== input.tenant) throw invalid()
      }
      const id = randomUUID()
      const base = { id, ref: input.ref, name: input.name, tenant: input.tenant, nodeId, zone: input.zone,
        kind: input.kind, endpoint: site.key, config: input.app ?? {} }
      if (input.app) {
        if (input.app.cp && input.app.cp.tenant !== input.tenant || input.app.allowLive && !site.zone.allowLive) throw invalid()
        if (!(input.app.type === 'CP' && !input.app.cp && env.SECURITY_APP_PAIRING_ENABLED === '1')) {
          managedAppTarget({ ...base, revision: 1, credentials: [] }, env)
        }
      }
      if (!(await tx.serviceIdentity.createMany({ data: base, skipDuplicates: true })).count) throw conflict()
      if (input.kind.startsWith('COMPUTE_')) {
        await vault(tx, env).write(base, { kind: 'COMPUTE_BEARER', value: randomBytes(32).toString('base64url'), revision: 0 }, actor)
      }
      if (input.kind === 'COMPUTE_HERMES') {
        await vault(tx, env).write(base, { kind: 'GATEWAY_BEARER', value: randomBytes(32).toString('hex'), revision: 0 }, actor)
      }
      await invalidate(tx, base)
      await audit(tx, 'SERVICE_CREATED', id, 1, actor)
      return tx.serviceIdentity.findUniqueOrThrow({ where: { id }, select: identitySelect })
    })
    res.status(201).json(row)
  })

  router.put('/services/:id', async (req, res) => {
    const id = parse(uuid, req.params.id)
    const input = parse(update, req.body)
    const actor = res.locals.user!.id
    const updated = await write(async tx => {
      const row = await current(tx, id, input.revision)
      if (input.app) {
        if (pairedAppConfig(row.config)) throw conflict()
        if (input.app.cp && input.app.cp.tenant !== row.tenant || !row.endpoint ||
          input.app.allowLive && !securityZones(env).endpoint(row.zone, row.kind, row.endpoint).zone.allowLive) throw invalid()
        managedAppTarget({ ...row, config: input.app, credentials: [] }, env)
      }
      const result = await tx.serviceIdentity.update({ where: { id }, data: { name: input.name, config: input.app,
        revision: { increment: 1 }, testedRevision: null, testStatus: null }, select: identitySelect })
      await invalidate(tx, row)
      await audit(tx, 'SERVICE_UPDATED', id, result.revision, actor)
      return result
    })
    res.json(updated)
  })

  router.put('/services/:id/credentials', async (req, res) => {
    const id = parse(uuid, req.params.id)
    const input = parse(credential, req.body)
    if (input.kind === 'TLS_CLIENT_KEY') throw invalid()
    const actor = res.locals.user!.id
    const result = await write(async tx => {
      const row = await current(tx, id, input.serviceRevision)
      if (pairedAppConfig(row.config) && input.kind !== 'CA_TRUST') throw conflict()
      const metadata = await vault(tx, env).write(row, input, actor)
      await tx.serviceIdentity.update({ where: { id }, data: { revision: { increment: 1 }, testedRevision: null, testStatus: null } })
      await invalidate(tx, row)
      return metadata
    })
    res.json(result)
  })

  router.post('/services/:id/credentials/:credential/revoke', async (req, res) => {
    const id = parse(uuid, req.params.id)
    const target = parse(uuid, req.params.credential)
    const input = parse(action, req.body)
    const actor = res.locals.user!.id
    await write(async tx => {
      await tx.$queryRaw`SELECT id FROM "ServiceIdentity" WHERE id = ${id}::uuid FOR UPDATE`
      const row = await tx.serviceIdentity.findUniqueOrThrow({ where: { id } })
      await vault(tx, env).revoke(id, target, input.revision, actor)
      const credential = await tx.serviceCredential.findUniqueOrThrow({ where: { id: target }, select: { kind: true } })
      if (credential.kind === 'TLS_CLIENT_KEY') {
        await tx.serviceCertificate.updateMany({ where: { serviceId: id, role: { in: ['APP_CLIENT', 'CP_APP_CLIENT', 'DESIGN_APP_CLIENT', 'TRADING_APP_CLIENT'] } }, data: { state: 'REVOKED' } })
      }
      await tx.serviceIdentity.update({ where: { id }, data: { revision: { increment: 1 }, testedRevision: null, testStatus: null } })
      await invalidate(tx, row)
    })
    res.sendStatus(204)
  })

  router.post('/services/:id/pair', async (req, res) => {
    const id = parse(uuid, req.params.id)
    const actor = res.locals.user!.id
    const input = parse(z.union([carpentersPairingInput, pairingInput]), req.body)
    res.json(input.version === '1' ? await pairCarpenters(db, id, input, actor, env) : await pairApplication(db, id, input, actor, env))
  })

  router.post('/services/:id/design-pair', async (req, res) => {
    res.json(await pairDesign(db, parse(uuid, req.params.id), parse(designPairingInput, req.body), env, res.locals.user!.id))
  })

  router.post('/services/:id/trading-pair', async (req, res) => {
    res.json(await pairTrading(db, parse(uuid, req.params.id), parse(tradingPairingInput, req.body), env, res.locals.user!.id))
  })

  router.post('/services/:id/reset-pairing', async (req, res) => {
    const id = parse(uuid, req.params.id)
    const { revision: version } = parse(action, req.body)
    const actor = res.locals.user!.id
    const result = await write(async tx => {
      const row = await current(tx, id, version)
      if (!['APP_CP', 'APP_DESIGN', 'APP_TRADING'].includes(row.kind) ||
          !['PENDING', 'DISABLED'].includes(row.state)) throw conflict()
      const { cp: _cp, cpPairing: _cpPairing, design: _design, trading: _trading,
        tradingPairing: _tradingPairing, ...app } = storedAppConfig.parse(row.config)
      const store = vault(tx, env)
      const credentials = await tx.serviceCredential.findMany({ where: { serviceId: id, revokedAt: null, kind: { not: 'CA_TRUST' } } })
      for (const entry of credentials) await store.revoke(id, entry.id, entry.revision, actor)
      await tx.serviceCertificate.updateMany({ where: { serviceId: id, state: { not: 'REVOKED' } }, data: { state: 'REVOKED' } })
      await tx.serviceExchange.deleteMany({ where: { serviceId: id } })
      const integrations = await tx.appIntegration.findMany({ where: { targetRef: row.ref }, select: { id: true } })
      await tx.serviceGrant.updateMany({ where: { integrationId: { in: integrations.map(entry => entry.id) }, revokedAt: null },
        data: { revokedAt: new Date(), revision: { increment: 1 } } })
      await tx.appIntegration.updateMany({ where: { targetRef: row.ref }, data: { enabled: false, drain: true,
        status: 'DISABLED', checkedAt: null, version: { increment: 1 } } })
      const updated = await tx.serviceIdentity.update({ where: { id }, data: { config: app, state: 'PENDING',
        epoch: { increment: 1 }, revision: { increment: 1 }, testedRevision: null, testStatus: null, testedAt: null }, select: identitySelect })
      await audit(tx, 'APP_PAIRING_RESET', id, updated.revision, actor)
      return updated
    })
    res.json(result)
  })

  router.post('/services/:id/certificates/:fingerprint/revoke', async (req, res) => {
    const id = parse(uuid, req.params.id)
    const fingerprint = parse(z.string().regex(/^[a-f0-9]{64}$/), req.params.fingerprint)
    const { revision: version } = parse(action, req.body)
    const actor = res.locals.user!.id
    await write(async tx => {
      const row = await current(tx, id, version)
      const cert = await tx.serviceCertificate.findUnique({ where: { fingerprint, serviceId: id } })
      if (!cert || cert.state === 'REVOKED') throw conflict()
      await tx.serviceCertificate.update({ where: { fingerprint }, data: { state: 'REVOKED' } })
      if (['APP_CLIENT', 'CP_APP_CLIENT', 'DESIGN_APP_CLIENT', 'TRADING_APP_CLIENT'].includes(cert.role) && cert.state === 'CURRENT') {
        const credential = await tx.serviceCredential.findUnique({ where: { serviceId_kind: { serviceId: id, kind: 'TLS_CLIENT_KEY' } } })
        if (credential && !credential.revokedAt) await vault(tx, env).revoke(id, credential.id, credential.revision, actor)
      }
      await tx.serviceIdentity.update({ where: { id }, data: { revision: { increment: 1 },
        testedRevision: null, testStatus: null } })
      await invalidate(tx, row)
      await audit(tx, 'CERTIFICATE_REVOKED', id, version + 1, actor)
    })
    res.sendStatus(204)
  })

  router.post('/services/:id/app-certificate', async (req, res) => {
    const { revision: version } = parse(action, req.body)
    res.json(await appClientCertificate(db, parse(uuid, req.params.id), version, env, res.locals.user!.id))
  })

  router.post('/services/:id/enroll', async (req, res) => {
    const body = parse(action.extend({ replace: z.boolean().default(false) }), req.body)
    res.status(201).json(await makeExchange(db, parse(uuid, req.params.id), body.revision, res.locals.user!.id, body.replace, env))
  })

  router.post('/services/:id/test', async (req, res) => {
    const id = parse(uuid, req.params.id)
    const { revision: version } = parse(action, req.body)
    await bootstrap.installation()
    const row = await db.serviceIdentity.findUnique({ where: { id, revision: version }, include: { credentials: { select: { kind: true } } } })
    if (!row || row.state === 'REVOKED' || row.state === 'DRAINING') throw conflict()
    let status = 'VERIFIED'
    try {
      if (row.kind === 'NODE') {
        const count = await db.serviceCertificate.count({ where: { serviceId: id, role: 'NODE_CLIENT', epoch: row.epoch,
          state: 'CURRENT', expiresAt: { gt: new Date() } } })
        if (!count || !row.observedAt || Date.now() - row.observedAt.getTime() >= heartbeatMaxAge) status = 'STALE'
      } else if (row.kind === 'APP_COMPUTE_CLIENT') await probeComputeClient(db, row.config)
      else if (row.kind.startsWith('APP_')) {
        const target = managedAppTarget(row, env)
        if (target.type === 'DESIGN' && !target.design) status = 'CONTRACT_PENDING'
        else {
          if (target.type === 'CP') await vault(db, env).material(id, version, ['DELEGATION_KEY'], true)
          const client = createConnectors(createAppTransport(env, undefined, managedAppSecrets(db, env, true)), managedAppDelegation(db, env, true))
          const scopes = await client.probe(target, AbortSignal.timeout(target.timeoutMs + 500), true)
          if (!scopes.length) status = 'CONTRACT_PENDING'
        }
      } else await probeCompute(db, row, env)
    } catch (error) {
      status = error instanceof ApiError && ['APP_UNAUTHORIZED', 'SERVICE_CREDENTIAL_UNAVAILABLE'].includes(error.code)
        ? 'UNAUTHORIZED' : 'UNAVAILABLE'
    }
    const result = await write(async tx => {
      await current(tx, id, version)
      await audit(tx, status === 'VERIFIED' ? 'SERVICE_VERIFIED' : 'SERVICE_TEST_FAILED', id, version, res.locals.user!.id)
      return tx.serviceIdentity.update({ where: { id }, data: { testedRevision: status === 'VERIFIED' ? version : null,
        testStatus: status, testedAt: new Date() }, select: identitySelect })
    })
    res.json(result)
  })

  router.post('/services/:id/attach-compute', async (req, res) => {
    const id = parse(uuid, req.params.id)
    const { revision: version } = parse(action, req.body)
    const node = await write(async tx => {
      const row = await current(tx, id, version)
      if (row.kind !== 'NODE' || row.state !== 'ACTIVE' || !row.nodeId || !row.observedAt ||
        Date.now() - row.observedAt.getTime() >= heartbeatMaxAge) throw conflict()
      const services = await tx.serviceIdentity.findMany({ where: { nodeId: row.nodeId, state: 'ACTIVE',
        kind: { in: ['COMPUTE_OLLAMA', 'COMPUTE_INFERENCE', 'COMPUTE_TELEMETRY'] } } })
      const get = (kind: string) => {
        const identity = services.filter(service => service.kind === kind && service.revision === service.testedRevision)
        if (identity.length > 1) throw conflict()
        return identity[0]?.endpoint ?? null
      }
      const ollamaUrl = get('COMPUTE_OLLAMA')
      if (!ollamaUrl) throw conflict()
      const existing = await tx.computeNode.findUnique({ where: { id: row.nodeId } })
      if (existing && (existing.enabled || await tx.inferenceJob.count({ where: { nodeId: row.nodeId,
        OR: [{ status: { in: ['RUNNING', 'CANCEL_REQUESTED'] } }, { held: true }] } }))) throw conflict()
      const data = { ollamaUrl, telemetryUrl: get('COMPUTE_TELEMETRY'), inferenceUrl: get('COMPUTE_INFERENCE'),
        enabled: false, inferenceEnabled: false, inferenceDrain: true }
      const result = await tx.computeNode.upsert({ where: { id: row.nodeId },
        create: { id: row.nodeId, name: row.name, ...data }, update: data, select: { id: true } })
      await audit(tx, 'COMPUTE_ATTACHED', id, version, res.locals.user!.id)
      return result
    })
    res.json(node)
  })

  router.post('/services/:id/state', async (req, res) => {
    const id = parse(uuid, req.params.id)
    const { revision: version, state } = parse(action.extend({ state: z.enum(['ACTIVE', 'DRAINING', 'DISABLED', 'REVOKED']) }), req.body)
    const result = await write(async tx => {
      const row = await current(tx, id, version)
      if (state === 'ACTIVE' && (row.state === 'DRAINING' || row.testedRevision !== version || row.testStatus !== 'VERIFIED' ||
          !row.testedAt || Date.now() - row.testedAt.getTime() > 900000 ||
          row.kind === 'NODE' && (!row.observedAt || Date.now() - row.observedAt.getTime() > heartbeatMaxAge))) throw conflict()
      if (state === 'ACTIVE' && row.kind.startsWith('COMPUTE_') && !row.managedAt && row.nodeId && row.endpoint) {
        const previous = await tx.computeNode.findFirst({ where: { id: row.nodeId, OR: [
          { ollamaUrl: row.endpoint }, { inferenceUrl: row.endpoint }, { telemetryUrl: row.endpoint },
        ] }, select: { id: true } })
        if (previous && await tx.inferenceJob.count({ where: { nodeId: previous.id,
          OR: [{ status: { in: ['RUNNING', 'CANCEL_REQUESTED'] } }, { held: true }] } })) throw conflict()
      }
      if (state === 'REVOKED' && row.kind === 'APP_COMPUTE_CLIENT' &&
          await tx.appComputePairing.findUnique({ where: { serviceId: id } })) {
        await revokeComputePairing(tx, id, env, res.locals.user!.id)
        return tx.serviceIdentity.findUniqueOrThrow({ where: { id }, select: identitySelect })
      }
      const becameRevoked = state === 'REVOKED'
      const actor = res.locals.user!.id
      const providerRevoked = becameRevoked ? await requestProviderRevocation(tx, row, env, actor) : undefined
      const result = await tx.serviceIdentity.update({ where: { id }, data: { state, revision: { increment: 1 },
        testedRevision: state === 'ACTIVE' ? version + 1 : null, ...(becameRevoked ? { epoch: { increment: 1 } } : {}),
        ...(state === 'ACTIVE' && row.kind.startsWith('COMPUTE_') ? { managedAt: new Date() } : {}),
      }, select: identitySelect })
      if (becameRevoked) {
        const activeCredentials = await tx.serviceCredential.findMany({ where: { serviceId: id, revokedAt: null },
          select: { id: true, revision: true } })
        const store = vault(tx, env)
        for (const entry of activeCredentials) await store.revoke(id, entry.id, entry.revision, actor)
        await tx.serviceCertificate.updateMany({ where: { serviceId: id }, data: { state: 'REVOKED' } })
        await tx.serviceExchange.updateMany({ where: { serviceId: id }, data: { expiresAt: new Date() } })
      }
      if (row.kind === 'NODE' && becameRevoked && row.nodeId) {
        await tx.computeNode.updateMany({ where: { id: row.nodeId }, data: { enabled: false, inferenceDrain: true } })
      }
      await invalidate(tx, row)
      await audit(tx, 'SERVICE_' + state, id, result.revision, res.locals.user!.id)
      return { ...result, ...(providerRevoked === undefined ? {} : { providerRevoked }) }
    }, state === 'REVOKED' ? 12_000 : undefined)
    res.json(result)
  })

  router.put('/grants', async (req, res) => {
    const { revision: version, grant } = parse(grantInput, req.body)
    const id = { integrationId: grant.integrationId, ownerId: grant.ownerId }
    const updated = await write(async tx => {
      const row = await tx.appIntegration.findUnique({ where: { id: id.integrationId } })
      const type = appType.safeParse(row?.type)
      if (!row || !type.success || !await tx.user.findUnique({ where: { id: id.ownerId }, select: { id: true } }) ||
        grant.scopes.some(scope => !appScopes(type.data).some(allowed => allowed === scope)) ||
        new Set(grant.scopes).size !== grant.scopes.length || grant.mock !== (row.mode === 'MOCK')) throw invalid()
      if (!grant.mock) {
        const target = await tx.serviceIdentity.findUnique({ where: { ref: row.targetRef } })
        if (!target || target.kind !== 'APP_' + row.type || target.state === 'REVOKED' || target.tenant !== grant.tenant) throw invalid()
      }
      const where = { integrationId_ownerId: id }
      const existing = await tx.serviceGrant.findUnique({ where })
      if ((existing?.revision ?? 0) !== version) throw conflict()
      if (!existing && await tx.serviceGrant.count() >= 512) throw invalid()
      const data = { ...id, config: grant, revision: version + 1, revokedAt: null }
      const grantRow = await tx.serviceGrant.upsert({ where, create: data, update: data })
      await audit(tx, 'GRANT_SET', undefined, grantRow.revision, res.locals.user!.id)
      return grantRow
    })
    res.json(updated)
  })

  router.post('/grants/:integration/:owner/revoke', async (req, res) => {
    const id = { integrationId: parse(uuid, req.params.integration), ownerId: parse(uuid, req.params.owner) }
    const input = parse(action, req.body)
    await write(async tx => {
      const result = await tx.serviceGrant.updateMany({ where: { ...id, revision: input.revision, revokedAt: null },
        data: { revokedAt: new Date(), revision: { increment: 1 } } })
      if (!result.count) throw conflict()
      await audit(tx, 'GRANT_REVOKED', undefined, input.revision + 1, res.locals.user!.id)
    })
    res.sendStatus(204)
  })

  router.post('/services/:id/approve-app-compute', async (req, res) => {
    const id = parse(uuid, req.params.id)
    res.json(await approveComputePairing(db, id, parse(approveComputeInput, req.body), res.locals.user!.id, env))
  })

  router.put('/app-compute-clients', async (req, res) => {
    const input = parse(z.strictObject({ revision: z.number().int().nonnegative(), client: computeClientInput }), req.body)
    res.json(await putComputeClient(db, computeClientFromInput(input.client), input.revision, res.locals.user!.id, env))
  })

  router.post('/activate-compute-clients', async (req, res) => {
    const { revision: version } = parse(action, req.body)
    await activateComputeClients(db, version, res.locals.user!.id, env)
    res.sendStatus(204)
  })

  router.post('/import-compute-clients', async (req, res) => {
    const { stage } = parse(z.strictObject({ stage: z.boolean() }), req.body)
    res.json(await importComputeClients(db, stage, res.locals.user!.id, env))
  })

  router.post('/import-applications', async (req, res) => {
    const { stage } = parse(z.strictObject({ stage: z.boolean() }), req.body)
    await bootstrap.installation()
    res.json(await importApplications(db, stage, env))
  })

  router.post('/activate-applications', async (req, res) => {
    const { revision: version } = parse(action, req.body)
    await write(async tx => {
      const installation = await securityBootstrap(tx, env).installation()
      if (installation.source !== 'LEGACY' || installation.revision !== version) throw conflict()
      const legacy = appDeployment(env)
      const rows = await tx.serviceIdentity.findMany({ where: { kind: { in: [...appKinds] }, state: 'ACTIVE' } })
      const grants = await tx.serviceGrant.findMany({ where: { revokedAt: null } })
      if (legacy.targets.some(target => !rows.some(row => row.ref === target.id && row.kind === 'APP_' + target.type &&
        row.revision === row.testedRevision)) || legacy.grants.some(grant => !grants.some(row =>
        row.integrationId === grant.integrationId && row.ownerId === grant.ownerId))) throw conflict()
      const appRuns = await tx.agentRun.count({ where: { appBindings: { not: {} }, status: { in: [
        'QUEUED', 'RUNNING', 'WAITING_FOR_TOOL', 'WAITING_FOR_APPROVAL', 'CANCEL_REQUESTED',
      ] } } })
      if (appRuns) throw conflict()
      await tx.securityInstallation.update({ where: { id: installation.id }, data: { source: 'MANAGED', revision: { increment: 1 } } })
      await tx.appIntegration.updateMany({ data: { status: 'UNCHECKED', version: { increment: 1 }, checkedAt: null } })
      await audit(tx, 'APPLICATION_SOURCE_MANAGED', undefined, version + 1, res.locals.user!.id)
    })
    res.sendStatus(204)
  })
  return router
}
