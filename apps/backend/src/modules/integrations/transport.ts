import { lookup } from 'node:dns/promises'
import { request } from 'node:https'
import { ApiError } from '../../http/errors.js'
import { endpoint, privateAddress, type AppTarget } from './deployment.js'
import { securityZones } from '../security/zones.js'
import { tradingRoot } from '../security/pairing/trading-protocol.js'
import { tradingTools, type TradingTool } from './trading.js'
import { z } from 'zod'
import { designPaths } from '../security/pairing/design-protocol.js'
import { entityId } from './catalog.js'

const cpPaths = {
  'integration.capabilities.read': '/api/service/v1/capabilities',
  'integration.daily_briefing': '/api/service/v1/briefing/daily',
  'integration.mutation.prepare': '/api/service/v1/mutations/prepare',
  'integration.mutation.status': '/api/service/v1/mutations/status',
  'integration.mutation.execute': '/api/service/v1/mutations/execute',
  'tasks.list': '/api/service/v1/tasks/list',
  'tasks.read.team': '/api/service/v1/tasks/team',
  'calendar.read.own': '/api/service/v1/calendar/own',
  'calendar.read.company': '/api/service/v1/calendar/company',
  'projects.list': '/api/service/v1/projects/list',
  'projects.read': '/api/service/v1/projects/details',
  'customers.search.basic': '/api/service/v1/customers/search',
} as const
export type CpOperation = keyof typeof cpPaths
export function isCpOperation(value: string): value is CpOperation {
  return Object.hasOwn(cpPaths, value)
}
const responseLimit = 256 * 1024
const offline = () => new ApiError(503, 'APP_OFFLINE', 'The application service is unavailable.')
const blocked = () => new ApiError(503, 'APP_TARGET_BLOCKED', 'The application service address is not approved.')
const invalid = () => new ApiError(502, 'APP_CONTRACT_MISMATCH', 'The application response does not match the registered contract.')
const unauthorized = () => new ApiError(403, 'APP_UNAUTHORIZED', 'The application rejected the service identity or operation.')
const timeout = () => new ApiError(504, 'APP_TIMEOUT', 'The application service did not respond within its deadline.')

export function createAppTransport(env: NodeJS.ProcessEnv = process.env, resolve = lookup,
  managedSecrets?: (target: AppTarget) => Promise<{ token?: string; ca?: string; key?: string; cert?: string }>) {
  const limits = new Map<string, { started: number; count: number; active: number; failures: number; blockedUntil: number }>()

  async function send(target: AppTarget, path: string, parent: AbortSignal, body?: string, delegation?: string, delegateHeader = 'X-CP-Delegation') {
    const zone = target.managed && securityZones(env).endpoint(target.managed.zone, 'APP_' + target.type, target.url)
    const url = zone ? zone.url : endpoint(target)
    const { token, ca, key, cert } = target.managed
      ? await (managedSecrets?.(target) ?? Promise.reject(unauthorized()))
      : { token: target.tokenEnv && env[target.tokenEnv], ca: target.caEnv && env[target.caEnv] }
    if (!token || !/^[\x21-\x7e]{1,2048}$/.test(token) || (target.caEnv && !ca)) throw unauthorized()
    const now = Date.now()
    const meter = limits.get(target.id) ?? { started: now, count: 0, active: 0, failures: 0, blockedUntil: 0 }
    limits.set(target.id, meter)
    if (now - meter.started >= 60_000) {
      meter.started = now
      meter.count = 0
    }
    if (meter.blockedUntil > now) throw offline()
    if (meter.count >= target.requestsPerMinute || meter.active >= 2) throw new ApiError(429, 'APP_BUSY', 'The application request limit was reached.')
    meter.count++
    meter.active++
    const deadline = AbortSignal.timeout(target.timeoutMs)
    const signal = AbortSignal.any([parent, deadline])
    let lookupAbort: (() => void) | undefined
    try {
      const addresses = await Promise.race([
        resolve(url.hostname, { family: 4, all: true }),
        new Promise<never>((_resolve, reject) => {
          lookupAbort = () => reject(timeout())
          signal.addEventListener('abort', lookupAbort, { once: true })
          if (signal.aborted) lookupAbort()
        }),
      ])
      const first = addresses[0]
      if (!first || addresses.some(({ address }) => (zone ? !zone.address(address) : !privateAddress(address)) ||
        target.network === 'FIXED_ADDRESS' && !target.addresses?.includes(address))) throw blocked()
      signal.throwIfAborted()
      const result = await new Promise<unknown>((resolveBody, reject) => {
        const outgoing = request({
          hostname: first.address, port: url.port || 443, servername: url.hostname, rejectUnauthorized: true,
          ...(ca ? { ca } : {}), ...(key && cert ? { key, cert } : {}), method: body === undefined ? 'GET' : 'POST',
          path, agent: false, signal, maxHeaderSize: 8192,
          headers: {
            Host: url.host, Accept: 'application/json', Authorization: 'Bearer ' + token,
            ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
            ...(delegation ? { [delegateHeader]: delegation } : {}),
          },
        }, async response => {
          try {
            const status = response.statusCode ?? 0
            if (status === 401 || status === 403) throw unauthorized()
            if (status === 409) throw new ApiError(409, 'APP_CONFLICT', 'The application rejected the current revision or approval.')
            if (status === 404) throw new ApiError(404, 'APP_RESOURCE_NOT_FOUND', 'The application resource is unavailable.')
            if (status === 429) throw new ApiError(429, 'APP_BUSY', 'The application request limit was reached.')
            if (status >= 500) throw offline()
            if (status !== 200 || response.headers['content-type']?.split(';')[0] !== 'application/json' ||
                Number(response.headers['content-length']) > responseLimit) throw invalid()
            const chunks: Buffer[] = []
            let length = 0
            for await (const chunk of response as AsyncIterable<Buffer>) {
              length += chunk.length
              if (length > responseLimit) throw invalid()
              chunks.push(chunk)
            }
            const value = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length))
            try { resolveBody(JSON.parse(value)) } catch { reject(invalid()) }
          } catch (error) {
            reject(error)
            response.destroy()
          }
        })
        outgoing.once('socket', socket => {
          socket.once('secureConnect', () => {
            if (socket.remoteAddress !== first.address) outgoing.destroy(blocked())
            else outgoing.end(body)
          })
        })
        outgoing.once('error', reject)
      })
      meter.failures = 0
      return result
    } catch (error) {
      const failure = deadline.aborted ? timeout() : parent.aborted ?
        new ApiError(409, 'APP_CANCELLED', 'The application request was cancelled.') : error instanceof ApiError ? error : offline()
      if (failure.code === 'APP_OFFLINE' || failure.code === 'APP_TIMEOUT') {
        meter.failures++
        if (meter.failures >= 3) {
          meter.blockedUntil = Date.now() + 30_000
          meter.failures = 0
        }
      }
      throw failure
    } finally {
      if (lookupAbort) signal.removeEventListener('abort', lookupAbort)
      meter.active--
    }
  }

  return {
    cp(target: AppTarget, operation: CpOperation, signal: AbortSignal, body?: string, delegation?: string) {
      if (target.type !== 'CP' || !Object.hasOwn(cpPaths, operation) ||
          (operation === 'integration.capabilities.read' ? body !== undefined || Boolean(delegation) : !body || !delegation)) throw blocked()
      return send(target, cpPaths[operation], signal, body, delegation)
    },
    design(target: AppTarget, operation: keyof typeof designPaths, signal: AbortSignal, delegation: string, body?: string) {
      if (target.type !== 'DESIGN' || !target.managed?.clientTls || !target.design || !delegation ||
          !Object.hasOwn(designPaths, operation) || (operation === 'integration.capabilities') !== (body === undefined)) throw blocked()
      return send(target, '/api/service/v1' + designPaths[operation], signal, body, delegation, 'X-MDS-Delegation')
    },
    tradingPath(operation: TradingTool | 'get_capabilities' | 'test_connection', params: { id?: string; after?: string } = {}) {
      if (operation === 'get_capabilities') return tradingRoot + '/capabilities'
      if (operation === 'test_connection') return tradingRoot + '/connection-test'
      if (!Object.hasOwn(tradingTools, operation)) throw blocked()
      const tool = tradingTools[operation]
      if (tool.path.includes('{id}') !== Boolean(params.id) || params.id && !z.uuid().safeParse(params.id).success ||
          params.after && (!tool.paginated || !z.uuid().safeParse(params.after).success)) throw blocked()
      const path = tradingRoot + tool.path.replace('{id}', params.id ?? '')
      return tool.paginated ? path + (operation === 'trading_notes' ? '?limit=3' : '?limit=10') + (params.after ? '&after=' + params.after : '') : path
    },
    trading(target: AppTarget, path: string, signal: AbortSignal, delegation: string) {
      if (target.type !== 'TRADING' || !target.trading || !target.managed?.clientTls || !delegation ||
          !path.startsWith(tradingRoot + '/')) throw blocked()
      return send(target, path, signal, undefined, delegation, 'X-Harness-Delegation')
    },
    genericProbe(target: AppTarget, signal: AbortSignal) {
      if (target.type !== 'GENERIC') throw blocked()
      return send(target, target.healthPath ?? '/health', signal)
    },
    homeForecast(target: AppTarget, signal: AbortSignal, entity: string) {
      if (target.type !== 'HOME' || !target.allowForecast || !entity.startsWith('weather.') ||
          !entityId.safeParse(entity).success) throw blocked()
      return send(target, '/api/services/weather/get_forecasts?return_response',
        signal, JSON.stringify({ entity_id: entity, type: 'hourly' }))
    },
    homeLight(target: AppTarget, signal: AbortSignal, entity: string, value: 'on' | 'off') {
      if (target.type !== 'HOME' || !target.allowDeviceActions || !entity.startsWith('light.') ||
          !entityId.safeParse(entity).success || (value !== 'on' && value !== 'off')) throw blocked()
      return send(target, value === 'on' ? '/api/services/light/turn_on' : '/api/services/light/turn_off',
        signal, JSON.stringify({ entity_id: entity }))
    },
    home(target: AppTarget, signal: AbortSignal, entity?: string) {
      if (target.type !== 'HOME' || (entity !== undefined && !entityId.safeParse(entity).success)) throw blocked()
      return send(target, entity ? '/api/states/' + entity : '/api/', signal)
    },
  }
}
