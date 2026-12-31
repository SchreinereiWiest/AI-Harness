import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { z } from 'zod'
import { tradingAccount, tradingChallenge, tradingScopes } from '../security/pairing/trading-protocol.js'
import { designAccount } from '../security/pairing/design-protocol.js'
import { appType, entityId } from './catalog.js'

export const reference = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/)
const secretRef = z.string().regex(/^APP_SECRET_[A-Z0-9_]+$/)
const account = z.strictObject({
  issuer: z.string().min(1).max(250), audience: z.string().min(1).max(250),
  tenant: z.uuid(), service: z.uuid(), token: z.uuid(), keyEnv: secretRef,
  serviceGrantVersion: z.number().int().positive(), tokenGrantVersion: z.number().int().positive(),
})
const target = z.strictObject({
  id: reference, type: appType, url: z.string().max(320),
  webOrigin: z.string().max(320).regex(/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/).optional(), tokenEnv: secretRef, caEnv: secretRef.optional(),
  network: z.enum(['SERVICE_DNS', 'FIXED_ADDRESS']),
  addresses: z.array(z.string().refine(value => isIP(value) === 4)).max(4).optional(),
  allowLive: z.boolean().default(false), allowDeviceActions: z.boolean().optional(), allowForecast: z.boolean().optional(), timeoutMs: z.number().int().min(250).max(8000).default(4000),
  healthPath: z.string().regex(/^\/(?:[A-Za-z0-9_-]+\/){0,4}[A-Za-z0-9_-]+$/).max(160).optional(),
  requestsPerMinute: z.number().int().min(1).max(120).default(30),
  cp: account.optional(),
})
export const grantSchema = z.strictObject({
  integrationId: z.uuid(), ownerId: z.uuid(),
  subject: z.string().min(1).max(120), externalActorId: z.uuid().optional(), tenant: z.string().min(1).max(120),
  scopes: z.array(z.string().max(64)).min(1).max(16),
  resources: z.array(z.union([z.uuid(), entityId])).max(64).default([]),
  mock: z.boolean().default(false),
})
const config = z.strictObject({ targets: z.array(target).max(32), grants: z.array(grantSchema).max(512) })
export const managedAppConfig = target.omit({ id: true, url: true, network: true, addresses: true, tokenEnv: true, caEnv: true, cp: true })
  .extend({ cp: account.omit({ keyEnv: true }).optional(), pinnedAddresses: target.shape.addresses, clientTls: z.boolean().default(false) })
export const cpPairingConfig = z.strictObject({
  id: z.uuid(), audience: account.shape.audience,
})
export const storedAppConfig = managedAppConfig.extend({
  cpPairing: cpPairingConfig.optional(), design: designAccount.optional(), trading: tradingAccount.optional(),
  tradingPairing: tradingChallenge.extend({ scopes: z.array(tradingScopes).min(1).max(4) }).optional(),
})
export type AppTarget = Omit<z.infer<typeof target>, 'tokenEnv' | 'cp'> & {
  tokenEnv?: string
  trading?: z.infer<typeof tradingAccount>
  design?: z.infer<typeof designAccount>
  cp?: z.infer<typeof managedAppConfig>['cp'] & { keyEnv?: string }
  managed?: { id: string; revision: number; zone: string; trust: boolean; clientTls?: boolean }
}
export type AppGrant = z.infer<typeof grantSchema> & { revision?: number }
const clusterService = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.svc(?:\.cluster\.local)?$/

export function privateAddress(address: string) {
  if (isIP(address) !== 4) return false
  const [a, b] = address.split('.').map(Number)
  return a === 10 || a === 172 && b! >= 16 && b! <= 31 || a === 192 && b === 168
}

export function endpoint(target: AppTarget) {
  if (!/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?\/?$/.test(target.url)) throw new Error('Invalid application endpoint')
  const url = URL.parse(target.url)
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' ||
      url.hash || url.search || url.port === '0' || isIP(url.hostname) || /(^|\.)localhost$/.test(url.hostname) ||
      /(^|\.)metadata(\.|$)/.test(url.hostname) || !/^[a-z0-9.-]+$/.test(url.hostname)) throw new Error('Invalid application endpoint')
  const service = clusterService.test(url.hostname) && !url.hostname.startsWith('kubernetes.')
  if (target.network === 'SERVICE_DNS' ? (!service || Boolean(target.addresses?.length)) :
    (!target.addresses?.length || target.addresses.some(address => !privateAddress(address)))) throw new Error('Invalid application network')
  if (target.webOrigin) {
    const web = URL.parse(target.webOrigin)
    if (!web || web.port === '0' || web.origin !== target.webOrigin || web.origin === url.origin ||
        isIP(web.hostname) || /(^|\.)localhost$/.test(web.hostname)) throw new Error('Invalid application web origin')
  }
  if (Boolean(target.cp) !== (target.type === 'CP') || (target.allowDeviceActions || target.allowForecast) && target.type !== 'HOME' ||
      target.healthPath !== undefined && target.type !== 'GENERIC') throw new Error('Invalid application identity')
  return url
}

export function appDeployment(env: NodeJS.ProcessEnv = process.env) {
  try {
    const data = env.APP_INTEGRATIONS_FILE
      ? config.parse(JSON.parse(readFileSync(env.APP_INTEGRATIONS_FILE, 'utf8')))
      : { targets: [], grants: [] }
    for (const entry of data.targets) endpoint(entry)
    const keys = data.grants.map(entry => entry.integrationId + '/' + entry.ownerId)
    if (new Set(keys).size !== keys.length || new Set(data.targets.map(entry => entry.id)).size !== data.targets.length ||
        new Set(data.targets.map(entry => entry.tokenEnv)).size !== data.targets.length) throw new Error()
    return data
  } catch {
    // Invalid deployment config must not affect unrelated services or expose input in logs.
    return { targets: [], grants: [] }
  }
}

export type AppDeployment = { targets: AppTarget[]; grants: AppGrant[] }
