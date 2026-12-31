import { activeAppDeployment, managedAppDelegation, managedAppSecrets } from './registry.js'
import { createAppTransport } from './transport.js'
import { Router, json } from 'express'
import { z } from 'zod'
import type { Database } from '../../db/client.js'
import { ApiError } from '../../http/errors.js'
import type { createAuth } from '../auth/router.js'
import type { AgentConfig } from '../agents/config.js'
import { appMode, appScopes, appType, operations, profileFor, isAppOperation, testOnlyOperation } from './catalog.js'
import { createConnectors } from './connectors.js'
import { reference } from './deployment.js'
import { effectiveBindings } from './policy.js'

const invalid = () => new ApiError(400, 'APP_INTEGRATION_INVALID', 'Invalid application integration configuration.')
const changed = () => new ApiError(409, 'APP_INTEGRATION_CHANGED', 'The application integration configuration changed.')
const input = z.strictObject({
  version: z.number().int().nonnegative(), type: appType, name: z.string().trim().min(1).max(100),
  targetRef: reference, mode: appMode, scopes: z.array(z.string().max(80)).min(1).max(16),
  enabled: z.boolean(), drain: z.boolean(),
})

export function createIntegrationsRouter(db: Database, auth: ReturnType<typeof createAuth>, agent: AgentConfig | null) {
  const router = Router()
  const connectors = createConnectors(createAppTransport(process.env, undefined, managedAppSecrets(db)), managedAppDelegation(db))
  router.use(auth.requireSession)
  router.get('/features', async (_req, res) => {
    const owner = res.locals.user!.id
    const runtime = agent?.manifest && await db.agentDefinition.findUnique({ where: { id: 'hermes' } })
    if (!agent || !runtime || !runtime.enabled || runtime.state !== 'reachable' || runtime.healthSignature !== agent.signature) {
      res.json([])
      return
    }
    const deployment = await activeAppDeployment(db)
    const result = await Promise.all(Object.entries(profileFor).map(async ([type, profile]) => ({
      type, profile, tools: Object.keys(await effectiveBindings(db, owner, profile, deployment)).filter(name => agent.tools.some(tool => tool === name)),
    })))
    res.json(result.filter(value => value.tools.length))
  })

  router.use(auth.requireRole('ADMIN'), json({ limit: '12kb' }))
  router.get('/', async (_req, res) => {
    const [rows, deployment] = await Promise.all([
      db.appIntegration.findMany({ orderBy: [{ type: 'asc' }, { name: 'asc' }], take: 100 }),
      activeAppDeployment(db),
    ])
    res.json({
      entries: rows, targets: deployment.targets.map(({ id, type, allowLive }) => ({ id, type, allowLive })),
      catalog: appType.options.map(type => ({
        type, scopes: appScopes(type), contract: type === 'CP' ? 'cp-service-v1' : type === 'DESIGN' ? 'mds-service-1.0' : type === 'TRADING' ? 'tc-service-v1' : 'REST',
        operations: Object.entries(operations).filter(([, operation]) => operation.app === type)
          .map(([id, operation]) => ({ id, scope: operation.scope, effect: operation.effect, dataClass: operation.dataClass })),
      })),
    })
  })

  router.put('/:id', async (req, res) => {
    const id = z.uuid().safeParse(req.params.id)
    const parsed = input.safeParse(req.body)
    if (!id.success || !parsed.success) throw invalid()
    const { version, ...data } = parsed.data
    const deployment = await activeAppDeployment(db)
    const catalog = appScopes(data.type)
    if (data.scopes.some(scope => !catalog.includes(scope as typeof catalog[number])) ||
        new Set(data.scopes).size !== data.scopes.length ||
        (data.mode === 'LIVE' && Object.keys(operations).some(name => isAppOperation(name) && testOnlyOperation(name) &&
          data.scopes.includes(operations[name].scope))) ||
        (data.mode === 'MOCK' ? data.targetRef !== 'synthetic' :
          !deployment.targets.some(target => target.id === data.targetRef && target.type === data.type &&
            (data.mode === 'TEST' || target.allowLive)))) throw invalid()

    const status = data.enabled && !data.drain ? 'UNCHECKED' : 'DISABLED'
    const result = await db.$transaction(async tx => {
      if (!version) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215903)`
        if (await tx.appIntegration.count() >= 100) throw new ApiError(409, 'APP_INTEGRATION_LIMIT', 'The application integration limit was reached.')
        const created = await tx.appIntegration.createMany({ data: { id: id.data, ...data, status }, skipDuplicates: true })
        if (!created.count) throw changed()
      } else {
        const updated = await tx.appIntegration.updateMany({ where: { id: id.data, version, type: data.type },
          data: { ...data, status, checkedAt: null, version: { increment: 1 } } })
        if (!updated.count) throw changed()
      }
      return tx.appIntegration.findUniqueOrThrow({ where: { id: id.data } })
    })
    res.json(result)
  })

  router.post('/:id/test', async (req, res) => {
    const id = z.uuid().safeParse(req.params.id)
    if (!id.success) throw invalid()
    const row = await db.appIntegration.findUnique({ where: { id: id.data } })
    if (!row?.enabled || row.drain) throw invalid()
    const target = (await activeAppDeployment(db)).targets.find(entry => entry.id === row.targetRef && entry.type === row.type)
    let status = 'UNCONFIGURED'
    if (row.mode === 'MOCK') status = 'MOCK_READY'
    else if (target && (row.mode !== 'LIVE' || target.allowLive)) {
      try {
        const scopes = await connectors.probe(target, AbortSignal.timeout(target.timeoutMs + 500))
        status = row.scopes.every(scope => scopes.includes(scope))
          ? row.mode === 'LIVE' ? 'LIVE_READY' : 'TEST_READY'
          : 'CONTRACT_MISMATCH'
      } catch (error) {
        status = error instanceof ApiError && error.code === 'APP_UNAUTHORIZED' ? 'UNAUTHORIZED'
          : error instanceof ApiError && error.code === 'APP_CONTRACT_MISMATCH' ? 'CONTRACT_MISMATCH'
          : 'OFFLINE'
      }
    }
    const updated = await db.$transaction(async tx => {
      if (target?.managed) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215906)`
        const id = target.managed.id
        const current = await tx.serviceIdentity.findUnique({ where: { id } })
        if (current?.revision !== target.managed.revision || current.state !== 'ACTIVE') throw changed()
      }
      return tx.appIntegration.updateMany({ where: { id: row.id, version: row.version },
        data: { status, checkedAt: new Date() } })
    })
    if (!updated.count) throw changed()
    res.json({ id: row.id, status })
  })
  return router
}
