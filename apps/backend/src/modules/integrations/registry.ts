import type { Database } from '../../db/client.js'
import { audit, conflict, invalid, securityBootstrap, type SecurityDb } from '../security/bootstrap.js'
import { securityZones } from '../security/zones.js'
import { tlsClientBundle, vault } from '../security/credentials.js'
import { appDeployment, endpoint, grantSchema, managedAppConfig, storedAppConfig, type AppDeployment, type AppTarget } from './deployment.js'
import { appScopes } from './catalog.js'

type RegistryReader = Partial<Pick<SecurityDb, 'securityInstallation' | 'serviceIdentity' | 'serviceGrant'>>
export const appKinds = ['APP_CP', 'APP_HOME', 'APP_DESIGN', 'APP_TRADING', 'APP_GENERIC'] as const

export function managedAppTarget(row: { id: string; ref: string; revision: number; zone: string; kind: string;
  endpoint: string | null; config: unknown; credentials: { kind: string }[] }, env = process.env): AppTarget {
  const config = storedAppConfig.safeParse(row.config)
  if (!row.endpoint || !config.success || row.kind !== 'APP_' + config.data.type) throw invalid()
  const policy = securityZones(env).endpoint(row.zone, row.kind, row.endpoint)
  const { cpPairing: _pairing, tradingPairing: _tradingPairing, ...app } = config.data
  const target: AppTarget = { ...app, id: row.ref, url: policy.url.origin,
    network: config.data.pinnedAddresses?.length ? 'FIXED_ADDRESS' : 'SERVICE_DNS', addresses: config.data.pinnedAddresses, allowLive: config.data.allowLive && policy.zone.allowLive,
    managed: { id: row.id, revision: row.revision, zone: row.zone, clientTls: config.data.clientTls, trust: row.credentials.some(entry => entry.kind === 'CA_TRUST') } }
  if (target.addresses?.some(address => !policy.address(address))) throw invalid()
  if (Boolean(target.cp) !== (target.type === 'CP') || (target.allowDeviceActions || target.allowForecast) && target.type !== 'HOME' ||
      target.healthPath !== undefined && target.type !== 'GENERIC') throw invalid()
  if (target.webOrigin && (target.webOrigin === target.url || URL.parse(target.webOrigin)?.origin !== target.webOrigin)) throw invalid()
  return target
}

export async function activeAppDeployment(db: RegistryReader, env = process.env): Promise<AppDeployment> {
  const source = await db.securityInstallation?.findFirst({ select: { source: true } })
  if (!env.SECURITY_INSTALLATION_FILE && source?.source !== 'MANAGED') return appDeployment(env)
  if (!db.securityInstallation || !db.serviceIdentity || !db.serviceGrant) return { targets: [], grants: [] }
  const installation = await securityBootstrap({ securityInstallation: db.securityInstallation }, env).installation().catch(() => null)
  if (!installation) return { targets: [], grants: [] }
  if (installation.source !== 'MANAGED') return appDeployment(env)
  const [rows, grants] = await Promise.all([
    db.serviceIdentity.findMany({ where: { kind: { in: [...appKinds] }, state: 'ACTIVE' },
      include: { credentials: { select: { kind: true, expiresAt: true, revokedAt: true } } } }),
    db.serviceGrant.findMany({ where: { revokedAt: null } }),
  ])
  return {
    targets: rows.flatMap(row => {
      const now = new Date()
      const valid = (kind: string) => row.credentials.some(credential =>
        credential.kind === kind && !credential.revokedAt && (!credential.expiresAt || credential.expiresAt > now))
      if (row.testedRevision !== row.revision || !valid('APP_BEARER') ||
        (['APP_CP', 'APP_DESIGN', 'APP_TRADING'].includes(row.kind) && !valid('DELEGATION_KEY')) ||
        (row.credentials.some(entry => entry.kind === 'CA_TRUST') && !valid('CA_TRUST'))) return []
      try {
        const target = managedAppTarget(row, env)
        if (target.managed?.clientTls && !valid('TLS_CLIENT_KEY')) return []
        return [target]
      } catch { return [] }
    }),
    grants: grants.flatMap(row => {
      const parsed = grantSchema.safeParse(row.config)
      return parsed.success && parsed.data.integrationId === row.integrationId && parsed.data.ownerId === row.ownerId
        ? [{ ...parsed.data, revision: row.revision }] : []
    }),
  }
}

export function managedAppSecrets(db: SecurityDb, env = process.env, probe = false) {
  return async (target: AppTarget, stagedTls?: { key: string; certificate: string }) => {
    if (!target.managed) throw invalid()
    const { id, revision, trust, clientTls } = target.managed
    const values = await vault(db, env).material(id, revision,
      ['APP_BEARER', ...(trust ? ['CA_TRUST' as const] : []),
        ...(clientTls && !stagedTls ? ['TLS_CLIENT_KEY' as const] : [])], probe)
    const pair = stagedTls ?? (clientTls ? tlsClientBundle.parse(JSON.parse(values.get('TLS_CLIENT_KEY')!)) : undefined)
    return { token: values.get('APP_BEARER'), ca: values.get('CA_TRUST'), key: pair?.key, cert: pair?.certificate }
  }
}

export function managedAppDelegation(db: SecurityDb, env = process.env, probe = false) {
  return async (target: AppTarget) => {
    if (!target.managed || !['CP', 'DESIGN', 'TRADING'].includes(target.type)) throw invalid()
    return (await vault(db, env).material(target.managed.id, target.managed.revision, ['DELEGATION_KEY'], probe)).get('DELEGATION_KEY')
  }
}

export async function importApplications(db: Database, run: boolean, env = process.env) {
  const policy = securityZones(env)
  const legacy = appDeployment(env)
  if (env.APP_INTEGRATIONS_FILE && !legacy.targets.length && !legacy.grants.length) throw invalid()
  const targets = legacy.targets.map(target => {
    const url = endpoint(target)
    const kind = 'APP_' + target.type
    const allowed = policy.summaries.filter(zone => {
      try {
        const rule = policy.endpoint(zone.id, kind, url.origin)
        return target.network === (rule.zone.clusterService ? 'SERVICE_DNS' : 'FIXED_ADDRESS') &&
          (target.addresses ?? []).every(rule.address) && (!target.allowLive || rule.zone.allowLive)
      } catch { return false }
    })
    if (allowed.length !== 1) throw invalid()
    const { id, type, tokenEnv, caEnv, cp, allowLive, allowDeviceActions, allowForecast, timeoutMs, requestsPerMinute, healthPath, webOrigin } = target
    const account = cp && (({ keyEnv: _keyEnv, ...publicAccount }) => publicAccount)(cp)
    const token = env[tokenEnv]
    const ca = caEnv && env[caEnv]
    const key = cp && env[cp.keyEnv]
    if (!token || (cp && !key) || (caEnv && !ca)) throw invalid()
    return { kind, id, type, zone: allowed[0]!.id, endpoint: url.origin, token, ca, key,
      config: managedAppConfig.parse({ type, allowLive, allowDeviceActions, allowForecast, timeoutMs, requestsPerMinute, healthPath, webOrigin, cp: account, pinnedAddresses: target.addresses }) }
  })
  const summary = { targets: targets.length, grants: legacy.grants.length }
  if (!run) return summary
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215906)`
    const installation = await securityBootstrap(tx, env).installation()
    if (installation.source !== 'LEGACY') throw conflict()
    const store = vault(tx, env)
    for (const target of targets) {
      const existing = await tx.serviceIdentity.findUnique({ where: { ref: target.id } })
      if (existing) {
        if (existing.kind !== target.kind || existing.endpoint !== target.endpoint || existing.zone !== target.zone ||
            existing.state === 'REVOKED') throw conflict()
        continue
      }
      const identity = await tx.serviceIdentity.create({ data: { ref: target.id, name: target.id,
        kind: target.kind, zone: target.zone, endpoint: target.endpoint, tenant: target.config.cp?.tenant ?? 'installation',
        config: target.config } })
      await store.write(identity, { kind: 'APP_BEARER', value: target.token, revision: 0 })
      if (target.ca) await store.write(identity, { kind: 'CA_TRUST', value: target.ca, revision: 0 })
      if (target.key) await store.write(identity, { kind: 'DELEGATION_KEY', value: target.key, revision: 0 })
    }
    for (const grant of legacy.grants) {
      const row = await tx.appIntegration.findUnique({ where: { id: grant.integrationId } })
      if (!row || !await tx.user.findUnique({ where: { id: grant.ownerId }, select: { id: true } }) ||
          grant.scopes.some(scope => !appScopes(row.type as AppTarget['type']).some(allowed => allowed === scope))) throw invalid()
      await tx.serviceGrant.createMany({ data: { integrationId: grant.integrationId, ownerId: grant.ownerId, config: grant }, skipDuplicates: true })
    }
    await audit(tx, 'APPLICATIONS_STAGED')
    return summary
  }, { timeout: 30000 })
}
