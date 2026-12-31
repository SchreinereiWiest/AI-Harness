import { createPublicKey, generateKeyPairSync, randomUUID, X509Certificate } from 'node:crypto'
import { z } from 'zod'
import type { ServiceIdentity } from '../../../../generated/prisma/client.js'
import type { Database } from '../../../db/client.js'
import { ApiError } from '../../../http/errors.js'
import { audit, conflict, unavailable } from '../bootstrap.js'
import { tlsClientBundle, vault } from '../credentials.js'
import { certFingerprint, digest } from '../pki.js'
import { securityZones } from '../zones.js'
import { newPairingLeaf, withPairingIdentity, type Tx } from './identity.js'
import { pairingTransport, type Tls } from './transport.js'
import { tradingChallenge, tradingCredential, tradingExchange, tradingInvitation, tradingMismatch, tradingProof, tradingRoot,
  tradingRotation, type TradingAccount } from './trading-protocol.js'

const certificateRole = 'TRADING_APP_CLIENT'
const rotationKind = 'TRADING_ROTATION'
const ok = z.strictObject({ version: z.literal('1'), status: z.literal('ok') })
const stagedRotation = z.strictObject({ tls: z.string().max(23_000), token: z.string().max(43), credential: tradingCredential })

export const tradingPairingInput = z.strictObject({
  revision: z.number().int().positive(), invitation: tradingInvitation.optional(),
})

function client(row: ServiceIdentity, pins: string[] | undefined, ca: string, env: NodeJS.ProcessEnv) {
  const target = securityZones(env).endpoint(row.zone, row.kind, row.endpoint!)
  return pairingTransport({ ...target, address: ip => target.address(ip) && (!pins?.length || pins.includes(ip)) }, ca)
}

function checked<S extends z.ZodType>(response: { status: number; body: unknown }, status: number, schema: S): z.infer<S> {
  if (response.status === 401 || response.status === 403) throw new ApiError(403, 'TRADING_PAIRING_DENIED', 'TradingCockpit denied the pairing operation.')
  if (response.status === 409) throw new ApiError(409, 'TRADING_PAIRING_STATE', 'TradingCockpit rejected the current pairing state.')
  if (response.status === 429 || response.status >= 500) throw new ApiError(503, 'TRADING_PAIRING_UNAVAILABLE', 'TradingCockpit could not process the request.')
  const parsed = schema.safeParse(response.body)
  if (response.status !== status || !parsed.success) throw tradingMismatch()
  return parsed.data
}

function authorized(send: ReturnType<typeof pairingTransport>, key: string, config: TradingAccount, token: string, tls: Tls) {
  return (path: string, operation: string, purpose: 'connection-test' | 'credential-rotation', body?: string) => {
    const target = tradingRoot + path
    const proof = tradingProof(key, config, { account: config, run: randomUUID(), step: randomUUID(), operation, purpose,
      path: target, method: body === undefined ? 'GET' : 'POST', body })
    return send(target, tls, body, { Authorization: 'Bearer ' + token, 'X-Harness-Delegation': proof })
  }
}

async function commitToken(tx: Tx, row: ServiceIdentity, token: string, expiresAt: Date, env: NodeJS.ProcessEnv, actor?: string) {
  const current = await tx.serviceCredential.findUnique({ where: { serviceId_kind: { serviceId: row.id, kind: 'APP_BEARER' } } })
  await vault(tx, env).write(row, { kind: 'APP_BEARER', value: token, expiresAt: expiresAt.toISOString(), revision: current?.revision ?? 0 }, actor)
}

export async function pairTrading(db: Database, id: string, input: z.infer<typeof tradingPairingInput>, env = process.env, actor?: string) {
  if (env.SECURITY_TRADING_PAIRING_ENABLED !== '1' || env.SECURITY_APP_CERTIFICATES_ENABLED !== '1') throw unavailable()
  const prepared = await withPairingIdentity(db, id, 'APP_TRADING', env, async (tx, row, config) => {
    if (row.state !== 'PENDING') throw conflict()
    if (config.trading || config.tradingPairing || !input.invitation) return row.revision
    const store = vault(tx, env)
    const existing = await tx.serviceCredential.findMany({ where: { serviceId: id } })
    if (existing.some(entry => entry.kind === 'APP_BEARER' && !entry.revokedAt)) throw conflict()
    await store.material(id, row.revision, ['CA_TRUST'], true)
    const currentTls = existing.find(entry => entry.kind === 'TLS_CLIENT_KEY')
    const currentKey = existing.find(entry => entry.kind === 'DELEGATION_KEY')
    if (currentTls && !currentTls.revokedAt) return row.revision
    const { issued, tls } = await newPairingLeaf(id, certificateRole, env)
    const key = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    await store.write(row, { kind: 'DELEGATION_KEY', value: key, revision: currentKey?.revision ?? 0 }, actor)
    await store.write(row, { kind: 'TLS_CLIENT_KEY', value: tls, revision: currentTls?.revision ?? 0, expiresAt: issued.expiresAt.toISOString() }, actor)
    await tx.serviceCertificate.create({ data: { ...issued, serviceId: id, epoch: row.epoch, state: 'CURRENT' } })
    await tx.serviceIdentity.update({ where: { id }, data: { revision: { increment: 1 }, testStatus: 'TRADING_PREPARED' } })
    await audit(tx, 'TRADING_PAIRING_PREPARED', id, row.revision + 1, actor)
    return row.revision + 1
  }, input.revision)
  const exchanged = await withPairingIdentity(db, id, 'APP_TRADING', env, async (tx, row, config) => {
    if (row.state !== 'PENDING') throw conflict()
    if (config.trading) return row.revision
    if (!input.invitation && !config.tradingPairing) return 'invitation-required' as const
    const values = await vault(tx, env).material(id, row.revision, ['CA_TRUST', 'DELEGATION_KEY', 'TLS_CLIENT_KEY'], true)
    const tls = tlsClientBundle.parse(JSON.parse(values.get('TLS_CLIENT_KEY')!))
    const key = values.get('DELEGATION_KEY')!
    const send = client(row, config.pinnedAddresses, values.get('CA_TRUST')!, env)
    const now = new Date()
    const previous = config.tradingPairing
    if (!previous || previous.expiresAt <= now.toISOString()) {
      if (!input.invitation || input.invitation.pairingId === previous?.pairingId) return 'invitation-required' as const
      const { scopes, code, pairingId, accountId, audience } = input.invitation
      const publicKey = createPublicKey(key)
      const jwk = publicKey.export({ format: 'jwk' })
      const challenge = checked(await send(tradingRoot + '/pairing/challenge', tls, JSON.stringify({
        version: '1', pairingId, code, instanceId: id, tenantId: row.tenant,
        profile: 'trading', serviceRole: 'trading-reader', scopes, publicKey: { kty: jwk.kty, crv: jwk.crv, x: jwk.x },
      })), 201, tradingChallenge)
      if (challenge.pairingId !== pairingId || challenge.audience !== audience || challenge.accountId !== accountId ||
          challenge.keyId !== digest(publicKey.export({ type: 'spki', format: 'der' })) ||
          Date.parse(challenge.expiresAt) <= +now || Date.parse(challenge.expiresAt) > +now + 605_000) throw tradingMismatch()
      await tx.serviceIdentity.update({ where: { id }, data: { config: { ...config, tradingPairing: { ...challenge, scopes } },
        revision: { increment: 1 }, testStatus: 'TRADING_CLAIMED' } })
      await audit(tx, 'TRADING_PAIRING_CLAIMED', id, row.revision + 1, actor)
      return 'claimed' as const
    }
    const identity = { audience: previous.audience, accountId: previous.accountId, pairingId: previous.pairingId, tenantId: row.tenant, instanceId: id }
    const response = await send(tradingRoot + '/pairing/exchange', tls, JSON.stringify({
      version: '1', pairingId: previous.pairingId, proof: tradingProof(key, identity, { nonce: previous.challenge }),
    }))
    if (response.status === 401 && z.object({ code: z.literal('INVALID_PAIRING') }).safeParse(response.body).success) return 'awaiting-approval' as const
    const receipt = checked(response, 201, tradingExchange)
    const cert = new X509Certificate(tls.certificate)
    const expiresAt = new Date(receipt.credential.expiresAt)
    if (Object.entries(identity).some(([field, value]) => receipt[field as keyof typeof identity] !== value) ||
        receipt.credential.version !== 1 || receipt.credential.confirmBy !== null ||
        receipt.credential.certificateFingerprint !== certFingerprint(cert) || expiresAt <= now || expiresAt > cert.validToDate ||
        receipt.scopes.some(scope => !previous.scopes.includes(scope))) throw tradingMismatch()
    await commitToken(tx, row, receipt.token, expiresAt, env, actor)
    const { tradingPairing: _pending, ...rest } = config
    await tx.serviceIdentity.update({ where: { id }, data: { config: { ...rest, trading: {
      ...identity, scopes: receipt.scopes, credential: receipt.credential,
    } }, revision: { increment: 1 }, testStatus: 'TRADING_PAIRED' } })
    await audit(tx, 'TRADING_PAIRING_PROVISIONED', id, row.revision + 1, actor)
    return row.revision + 1
  }, prepared)
  if (typeof exchanged === 'string') return { state: exchanged }

  return withPairingIdentity(db, id, 'APP_TRADING', env, async (tx, row, config) => {
    if (row.state !== 'PENDING' || !config.trading) throw conflict()
    const values = await vault(tx, env).material(id, row.revision, ['CA_TRUST', 'DELEGATION_KEY', 'TLS_CLIENT_KEY', 'APP_BEARER'], true)
    const send = client(row, config.pinnedAddresses, values.get('CA_TRUST')!, env)
    const call = authorized(send, values.get('DELEGATION_KEY')!, config.trading, values.get('APP_BEARER')!,
      tlsClientBundle.parse(JSON.parse(values.get('TLS_CLIENT_KEY')!)))
    checked(await call('/connection-test', 'test_connection', 'connection-test'), 200, ok)
    return { state: 'verified' as const }
  }, exchanged)
}

export async function rotateTrading(db: Database, id: string, revision: number, env = process.env, actor?: string) {
  if (env.SECURITY_TRADING_PAIRING_ENABLED !== '1' || env.SECURITY_APP_CERTIFICATES_ENABLED !== '1') throw unavailable()
  await withPairingIdentity(db, id, 'APP_TRADING', env, async (tx, row, config) => {
    if (row.state !== 'ACTIVE' || !config.trading) throw conflict()
    const previous = await tx.serviceCredential.findUnique({ where: { serviceId_kind: { serviceId: id, kind: rotationKind } } })
    if (previous && !previous.revokedAt && previous.expiresAt && previous.expiresAt > new Date()) return
    const cert = await tx.serviceCertificate.findFirst({ where: { serviceId: id, role: certificateRole, state: 'CURRENT' } })
    if (!cert || +cert.expiresAt - Date.now() > Math.min(8 * 3_600_000, (+cert.expiresAt - +cert.validFrom) / 3)) throw conflict()
    const store = vault(tx, env)
    const values = await store.material(id, revision, ['CA_TRUST', 'DELEGATION_KEY', 'TLS_CLIENT_KEY', 'APP_BEARER'])
    const send = client(row, config.pinnedAddresses, values.get('CA_TRUST')!, env)
    const call = authorized(send, values.get('DELEGATION_KEY')!, config.trading, values.get('APP_BEARER')!,
      tlsClientBundle.parse(JSON.parse(values.get('TLS_CLIENT_KEY')!)))
    const { issued, tls } = await newPairingLeaf(id, certificateRole, env)
    const receipt = checked(await call('/credentials/rotate', 'rotate_credential', 'credential-rotation',
      JSON.stringify({ certificateFingerprint: issued.fingerprint })), 201, tradingRotation)
    if (receipt.credential.certificateFingerprint !== issued.fingerprint || !receipt.credential.confirmBy ||
        Date.parse(receipt.credential.confirmBy) <= Date.now() || receipt.credential.version !== config.trading.credential.version + 1) throw tradingMismatch()
    await tx.serviceCertificate.updateMany({ where: { serviceId: id, role: certificateRole, state: 'STAGED' }, data: { state: 'REVOKED' } })
    await tx.serviceCertificate.create({ data: { ...issued, serviceId: id, epoch: row.epoch, state: 'STAGED' } })
    await store.write(row, { kind: rotationKind, revision: previous?.revision ?? 0, expiresAt: issued.expiresAt.toISOString(),
      value: JSON.stringify({ tls, token: receipt.token, credential: receipt.credential }) }, actor)
    await audit(tx, 'TRADING_ROTATION_STAGED', id, revision, actor)
  }, revision)

  const current = await withPairingIdentity(db, id, 'APP_TRADING', env, async (tx, row, config) => {
    if (row.state !== 'ACTIVE' || !config.trading) throw conflict()
    const store = vault(tx, env)
    const values = await store.material(id, revision, ['CA_TRUST', 'DELEGATION_KEY', rotationKind])
    const staged = stagedRotation.parse(JSON.parse(values.get(rotationKind)!))
    const { certificateFingerprint: fingerprint } = staged.credential
    const cert = await tx.serviceCertificate.findUniqueOrThrow({ where: { fingerprint, serviceId: id, state: 'STAGED' } })
    const record = await tx.serviceCredential.findUniqueOrThrow({ where: { serviceId_kind: { serviceId: id, kind: rotationKind } } })
    const send = client(row, config.pinnedAddresses, values.get('CA_TRUST')!, env)
    const call = authorized(send, values.get('DELEGATION_KEY')!, { ...config.trading, credential: staged.credential },
      staged.token, tlsClientBundle.parse(JSON.parse(staged.tls)))
    const confirm = await call('/credentials/confirm', 'confirm_credential', 'credential-rotation', '{}')
    if (confirm.status !== 204) {
      // A retry after a successful confirmation sees the new token in CURRENT and confirms it through connection-test.
      const probe = await call('/connection-test', 'test_connection', 'connection-test')
      if (probe.status === 401 && staged.credential.confirmBy && Date.parse(staged.credential.confirmBy) <= Date.now()) {
        await store.revoke(id, record.id, record.revision, actor)
        await tx.serviceCertificate.update({ where: { fingerprint }, data: { state: 'REVOKED' } })
        return null
      }
      checked(probe, 200, ok)
    }
    const expiresAt = new Date(Math.min(+cert.expiresAt, Date.parse(staged.credential.expiresAt)))
    const previous = await tx.serviceCredential.findUniqueOrThrow({ where: { serviceId_kind: { serviceId: id, kind: 'TLS_CLIENT_KEY' } } })
    await commitToken(tx, row, staged.token, expiresAt, env, actor)
    await store.write(row, { kind: 'TLS_CLIENT_KEY', value: staged.tls, revision: previous.revision, expiresAt: cert.expiresAt.toISOString() }, actor)
    await store.revoke(id, record.id, record.revision, actor)
    await tx.serviceCertificate.updateMany({ where: { serviceId: id, role: certificateRole, state: 'CURRENT' }, data: { state: 'RETIRED', retireAt: new Date() } })
    await tx.serviceCertificate.update({ where: { fingerprint }, data: { state: 'CURRENT' } })
    await tx.serviceIdentity.update({ where: { id }, data: { config: { ...config, trading: { ...config.trading,
      credential: { ...staged.credential, confirmBy: null, expiresAt: expiresAt.toISOString() } } }, revision: { increment: 1 },
      testedRevision: row.testedRevision === row.revision ? row.revision + 1 : null } })
    await audit(tx, 'TRADING_ROTATION_COMPLETED', id, revision + 1, actor)
    return { fingerprint, expiresAt, role: certificateRole }
  }, revision)
  if (!current) throw conflict()
  return current
}
