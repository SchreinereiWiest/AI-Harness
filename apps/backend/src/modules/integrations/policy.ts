import { activeAppDeployment } from './registry.js'
import type { SecurityDb } from '../security/bootstrap.js'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { AssistantProfilePolicy } from '@ai-harness/shared'
import type { Database } from '../../db/client.js'
import { ApiError } from '../../http/errors.js'
import { hasWireOperation, isAppOperation, isCpDraft, operations, profileFor, testOnlyOperation, type AppOperation } from './catalog.js'
import { type AppDeployment, type AppGrant, type AppTarget } from './deployment.js'

export const dataClasses = z.enum(['PUBLIC', 'INTERNAL', 'PERSONAL', 'CONFIDENTIAL', 'RESTRICTED', 'SECRET', 'UNKNOWN'])
export type DataClass = z.infer<typeof dataClasses>
export const dataPolicyVersion = 1

export function localDataPolicy(value: unknown) {
  const match = dataClasses.safeParse(value)
  if (!match.success || match.data === 'SECRET' || match.data === 'UNKNOWN') {
    throw new ApiError(403, 'APP_DATA_POLICY_DENIED', 'The data classification is not approved for model processing.')
  }
  return { classification: match.data, handling: 'LOCAL_ONLY', version: dataPolicyVersion } as const
}

const version = z.strictObject({
  integrationId: z.uuid(), version: z.number().int().positive(),
  grant: z.string().regex(/^[a-f0-9]{64}$/), policy: z.literal(dataPolicyVersion),
})
type Binding = z.infer<typeof version>
const bindingMap = z.record(z.string().refine(isAppOperation), version)
export type AppBindings = Record<string, Binding>
export type IntegrationDb = Pick<Database, 'appIntegration' | 'user'> & Partial<Pick<SecurityDb, 'securityInstallation' | 'serviceIdentity' | 'serviceGrant'>>
const denied = () => new ApiError(403, 'APP_POLICY_DENIED', 'The requested application operation is not available in this context.')

function bindingHash(grant: AppGrant, target?: AppTarget) {
  if (!target?.managed) return createHash('sha256').update(JSON.stringify([grant, target, dataPolicyVersion])).digest('hex')
  const { revision: _revision, ...managed } = target.managed
  const cp = target.cp && (({ token: _token, tokenGrantVersion: _tokenGrantVersion, ...policy }) => policy)(target.cp)
  const design = target.design && (({ token: _token, tokenGrantVersion: _tokenGrantVersion, generation: _generation, ...policy }) => policy)(target.design)
  const trading = target.trading && (({ credential: _credential, ...policy }) => policy)(target.trading)
  return createHash('sha256').update(JSON.stringify([grant, { ...target, managed, cp, design, trading }, dataPolicyVersion])).digest('hex')
}

function configured(mode: string, type: string, targetRef: string, deployment: AppDeployment) {
  if (mode === 'MOCK') return undefined
  return deployment.targets.find(target => target.id === targetRef && target.type === type &&
    (mode === 'TEST' || mode === 'LIVE' && target.allowLive))
}

function permits(name: AppOperation, mode: string, scopes: string[], status: string, grant: AppGrant, target?: AppTarget) {
  const { scope } = operations[name]
  if (!scopes.includes(scope) || !grant.scopes.includes(scope)) return false
  if (mode === 'MOCK') return operations[name].app !== 'TRADING' && grant.mock && status === 'MOCK_READY'
  if (testOnlyOperation(name) && mode !== 'TEST') return false
  if (name === 'home_forecast' && !target?.allowForecast) return false
  if (name === 'home_light_set' && (!target?.allowDeviceActions || !grant.scopes.includes('entity.read'))) return false
  if ((isCpDraft(name) || name === 'cp_project_commit') &&
      (!grant.externalActorId || !grant.scopes.includes('integration.mutation.prepare') ||
        !grant.scopes.includes('integration.mutation.status'))) return false
  if (name === 'cp_customer_draft' && !grant.scopes.includes('customers.search.basic')) return false
  return !grant.mock && Boolean(target) && hasWireOperation(name) && status === (mode === 'TEST' ? 'TEST_READY' : 'LIVE_READY') &&
    (target?.type !== 'CP' || target.cp?.tenant === grant.tenant) &&
    (target?.type !== 'DESIGN' || target.design?.tenant === grant.tenant) &&
    (target?.type !== 'TRADING' || target.trading?.tenantId === grant.tenant && target.trading.accountId === grant.externalActorId)
}

export async function effectiveBindings(db: IntegrationDb, ownerId: string, requestedProfile: string,
  deployment?: AppDeployment, restriction?: AssistantProfilePolicy): Promise<AppBindings> {
  deployment ??= await activeAppDeployment(db)
  const grants = deployment.grants.filter(grant => grant.ownerId === ownerId &&
    (!restriction?.integrationIds || restriction.integrationIds.includes(grant.integrationId)))
  if (!grants.length || !await db.user.findUnique({ where: { id: ownerId }, select: { id: true } })) return {}
  const rows = await db.appIntegration.findMany({
    where: { enabled: true, drain: false, id: { in: grants.map(grant => grant.integrationId) } },
  })
  const effective: AppBindings = {}
  for (const name of Object.keys(operations).filter(isAppOperation)) {
    const operation = operations[name]
    if (profileFor[operation.app] !== requestedProfile && !restriction?.integrationIds?.length) continue
    if ((restriction?.tools && !restriction.tools.includes(name)) ||
        (restriction?.dataClasses && !restriction.dataClasses.includes(operation.dataClass)) ||
        (restriction?.allowDrafts === false && operation.effect === 'draft') ||
        (restriction?.allowWrites === false && operation.effect === 'write') || restriction?.toolCalls === 0) continue
    const matches = rows.flatMap((row): Binding[] => {
      if (row.type !== operation.app) return []
      const grant = grants.find(value => value.integrationId === row.id)
      const target = configured(row.mode, row.type, row.targetRef, deployment)
      return grant && permits(name, row.mode, row.scopes, row.status, grant, target) ? [{
        integrationId: row.id, version: row.version, grant: bindingHash(grant, target), policy: dataPolicyVersion,
      }] : []
    })
    if (matches.length === 1) effective[name] = matches[0]!
  }
  return effective
}

export function runBindings(raw: unknown) {
  const parsed = bindingMap.safeParse(raw)
  if (!parsed.success) throw denied()
  return parsed.data
}

export async function authorizeOperation(db: IntegrationDb, actorId: string, rawBindings: unknown, name: AppOperation,
  input: Record<string, unknown> | null, deployment?: AppDeployment, derived?: { field: string; id: string }) {
  const binding = runBindings(rawBindings)[name]
  if (!binding) throw denied()
  const operation = operations[name]
  deployment ??= await activeAppDeployment(db)
  const [row, actor] = await Promise.all([
    db.appIntegration.findUnique({ where: { id: binding.integrationId } }),
    db.user.findUnique({ where: { id: actorId }, select: { id: true } }),
  ])
  const grant = deployment.grants.find(entry => entry.ownerId === actorId && entry.integrationId === binding.integrationId)
  if (!actor || !row?.enabled || row.drain || row.version !== binding.version || row.type !== operation.app || !grant) throw denied()
  const target = configured(row.mode, row.type, row.targetRef, deployment)
  if (binding.grant !== bindingHash(grant, target) || !permits(name, row.mode, row.scopes, row.status, grant, target)) throw denied()
  localDataPolicy(operation.dataClass)
  if (input) for (const field of ['id', 'projectId', 'entity', 'customerId', 'artifactId', 'assetId']) {
    const resource = input[field]
    if (resource !== undefined && (typeof resource !== 'string' || !grant.resources.includes(resource) && (derived?.field !== field || derived.id !== resource))) throw denied()
  }
  return { row, grant, target }
}

export async function mayReadAppRun(db: IntegrationDb, owner: string, rawBindings: unknown) {
  try {
    const names = Object.keys(runBindings(rawBindings)).filter(isAppOperation)
    if (!names.length) return true
    const deployment = await activeAppDeployment(db)
    for (const name of names) await authorizeOperation(db, owner, rawBindings, name, null, deployment)
    return true
  } catch {
    return false
  }
}
