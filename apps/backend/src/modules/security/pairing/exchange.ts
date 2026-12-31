import { generateKeyPairSync, createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { readFileSync } from 'node:fs'
import { request } from 'node:https'
import { z } from 'zod'
import type { Database } from '../../../db/client.js'
import { ApiError } from '../../../http/errors.js'
import { appScopes } from '../../integrations/catalog.js'
import { managedAppConfig } from '../../integrations/deployment.js'
import { isCarpentersPaired } from './carpenters.js'
import { audit, conflict, invalid, securityBootstrap, unavailable } from '../bootstrap.js'
import { vault } from '../credentials.js'
import { digest } from '../pki.js'
import { securityZones } from '../zones.js'

export const pairingInput = z.strictObject({
  version: z.literal(1), revision: z.number().int().positive(), exchangeId: z.uuid(), invitation: z.uuid(),
  code: z.string().regex(/^[A-Za-z0-9_-]{43}$/), instance: z.uuid(), audience: z.string().min(1).max(250),
  scopes: z.array(z.string().max(80)).min(1).max(16).refine(values => new Set(values).size === values.length),
})
const confirmation = z.strictObject({
  version: z.literal(1), exchangeId: z.uuid(), instance: z.uuid(), tenant: z.uuid(), audience: z.string(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/), scopes: z.array(z.string()).max(16),
})
const challenge = confirmation.extend({
  nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/), expiresAt: z.iso.datetime(), state: z.literal('approved'),
})
const receipt = confirmation.extend({
  state: z.literal('issued'), token: z.string().regex(/^[\x21-\x7e]{1,2048}$/),
  expiresAt: z.iso.datetime(), issuer: z.string().min(1).max(250), service: z.uuid(), tokenId: z.uuid(),
  serviceGrantVersion: z.number().int().positive(), tokenGrantVersion: z.number().int().positive(),
})
const blocked = () => new ApiError(403, 'PAIRING_DENIED', 'The approved pairing contract could not be verified.')

export async function pairApplication(db: Database, id: string, input: z.infer<typeof pairingInput>, actor: string, env = process.env) {
  if (env.SECURITY_APP_PAIRING_ENABLED !== '1') throw unavailable()
  const installation = await securityBootstrap(db, env).installation()
  if (input.scopes.some(scope => !appScopes('CP').some(allowed => allowed === scope))) throw invalid()
  const approvedScopes = [...input.scopes].sort()
  const requestId = digest(JSON.stringify([input.invitation, input.instance, input.audience, approvedScopes]))
  const row = await db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215906)`
    const target = await tx.serviceIdentity.findUnique({ where: { id, kind: 'APP_CP', state: 'PENDING' } })
    if (!target || isCarpentersPaired(target.config) || !target.endpoint || !z.uuid().safeParse(target.tenant).success) throw blocked()
    const previous = await tx.serviceExchange.findUnique({ where: { id: input.exchangeId } })
    if (previous && (previous.serviceId !== id || previous.fingerprint !== requestId || previous.codeHash !== digest(input.code) ||
        previous.epoch !== target.epoch || previous.expiresAt <= new Date())) throw blocked()
    if (previous?.completedAt) return null
    if (target.revision !== input.revision) throw conflict()
    if (previous && (previous.attempts >= 5 || previous.claimedAt && previous.claimedAt > new Date(Date.now() - 15000))) throw conflict()
    if (!previous) {
      if (await tx.serviceExchange.count({ where: { serviceId: id } }) ||
          await tx.serviceCredential.count({ where: { serviceId: id, kind: { in: ['DELEGATION_KEY', 'APP_BEARER'] } } })) throw conflict()
      const key = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' })
      await vault(tx, env).write(target, { kind: 'DELEGATION_KEY', revision: 0, value: key.toString() }, actor)
      await tx.serviceExchange.create({ data: { id: input.exchangeId, serviceId: id, epoch: target.epoch, revision: target.revision,
        fingerprint: requestId, codeHash: digest(input.code), expiresAt: new Date(Date.now() + 10 * 60000),
        claimedAt: new Date(), attempts: 1 } })
      await audit(tx, 'APP_PAIRING_STARTED', id, target.revision, actor)
    } else await tx.serviceExchange.update({ where: { id: previous.id }, data: { claimedAt: new Date(), attempts: { increment: 1 } } })
    return { ...target, endpoint: target.endpoint }
  })
  if (!row) return { state: 'paired' as const }
  try {
    const target = securityZones(env).endpoint(row.zone, row.kind, row.endpoint)
    const key = (await vault(db, env).material(row.id, row.revision, ['DELEGATION_KEY'], true)).get('DELEGATION_KEY')
    if (!key) throw blocked()
    const delegation = createPrivateKey(key)
    const publicKey = createPublicKey(delegation).export({ type: 'spki', format: 'der' }).toString('base64url')
    const fingerprint = digest(publicKey)
    const ca = readFileSync(env.SECURITY_PAIRING_CA_FILE!)
    const cert = readFileSync(env.SECURITY_PAIRING_CERT_FILE!)
    const tlsKey = readFileSync(env.SECURITY_PAIRING_KEY_FILE!)
    const signal = AbortSignal.timeout(11000)
    const addresses = await lookup(target.url.hostname, { family: 4, all: true })
    signal.throwIfAborted()
    if (!addresses.length || !addresses.every(entry => target.address(entry.address))) throw blocked()
    const address = addresses[0]!.address
    const base = { version: 1, exchangeId: input.exchangeId, installation: installation.id, invitation: input.invitation,
      instance: input.instance, tenant: row.tenant, audience: input.audience, fingerprint, scopes: approvedScopes }
    const matches = (value: z.infer<typeof confirmation>) =>
      value.exchangeId === base.exchangeId && value.instance === base.instance && value.tenant === base.tenant &&
      value.audience === base.audience && value.fingerprint === base.fingerprint &&
      JSON.stringify([...value.scopes].sort()) === JSON.stringify(approvedScopes)
    function send(path: 'challenge' | 'exchange', body: object) {
      const encoded = JSON.stringify(body)
      return new Promise<unknown>((resolve, reject) => {
        const outgoing = request({ hostname: address, servername: target.url.hostname, port: target.url.port || 443,
          ca, cert, key: tlsKey, minVersion: 'TLSv1.2', rejectUnauthorized: true, signal, agent: false, method: 'POST',
          path: '/api/service/v1/pairing/' + path,
          headers: { Host: target.url.host, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(encoded) },
        }, async response => {
          try {
            if (response.statusCode !== 200 || response.headers['content-type']?.split(';')[0] !== 'application/json') throw blocked()
            let data = ''
            for await (const chunk of response) {
              data += chunk
              if (data.length > 20000) throw blocked()
            }
            resolve(JSON.parse(data))
          } catch { response.destroy(); reject(blocked()) }
        })
        outgoing.on('error', reject)
        outgoing.on('socket', socket => socket.once('secureConnect', () => {
          if (socket.remoteAddress !== address) outgoing.destroy(blocked())
          else outgoing.end(encoded)
        }))
      })
    }
    const first = challenge.parse(await send('challenge', { ...base, code: input.code, publicKey }))
    const until = new Date(first.expiresAt).getTime()
    if (!matches(first) || until <= Date.now() || until > Date.now() + 120000) throw blocked()
    const proofData = JSON.stringify([1, base.exchangeId, base.installation, base.invitation, base.instance,
      base.tenant, base.audience, base.fingerprint, approvedScopes, first.nonce, first.expiresAt])
    const proof = sign(null, Buffer.from(proofData), delegation).toString('base64url')
    const last = receipt.parse(await send('exchange', { ...base, nonce: first.nonce, proof }))
    if (!matches(last) || new Date(last.expiresAt) <= new Date()) throw blocked()
    await db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215906)`
      const pending = await tx.serviceIdentity.findUnique({ where: { id, revision: row.revision, state: 'PENDING' } })
      if (!pending) throw conflict()
      const count = await tx.serviceExchange.updateMany({ where: { id: input.exchangeId, completedAt: null, expiresAt: { gt: new Date() } },
        data: { completedAt: new Date() } })
      if (!count.count) throw conflict()
      const app = managedAppConfig.parse(pending.config)
      await vault(tx, env).write(pending, { kind: 'APP_BEARER', revision: 0, value: last.token, expiresAt: last.expiresAt }, actor)
      await tx.serviceIdentity.update({ where: { id }, data: { revision: { increment: 1 }, config: { ...app, cp: {
        issuer: last.issuer, audience: last.audience, tenant: last.tenant, service: last.service, token: last.tokenId,
        serviceGrantVersion: last.serviceGrantVersion, tokenGrantVersion: last.tokenGrantVersion,
      } } } })
      await audit(tx, 'APP_PAIRED', id, row.revision + 1, actor)
    })
    return { state: 'paired' as const }
  } catch {
    await db.serviceExchange.updateMany({ where: { id: input.exchangeId, completedAt: null }, data: { claimedAt: null } })
    throw blocked()
  }
}
