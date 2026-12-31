import { createPrivateKey, createPublicKey, generateKeyPairSync, X509Certificate } from 'node:crypto'
import { z } from 'zod'
import type { ServiceIdentity } from '../../../../generated/prisma/client.js'
import type { Database } from '../../../db/client.js'
import { storedAppConfig } from '../../integrations/deployment.js'
import { audit, conflict, invalid, unavailable } from '../bootstrap.js'
import { tlsClientBundle, vault } from '../credentials.js'
import { certFingerprint } from '../pki.js'
import { securityZones } from '../zones.js'
import { newPairingLeaf, withPairingIdentity, type Tx } from './identity.js'
import { cpCode, cpMismatch, cpReceipt, cpStatus, pairedCpClient, type CpReceipt } from './cp-protocol.js'

const clientRole = 'CP_APP_CLIENT'
const proofKind = 'CP_PAIRING_PROOF'
const stagedKind = 'CP_ROTATION'
const overlap = 15 * 60_000
const freshKey = () => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const publicKey = (pem: string) => createPublicKey(createPrivateKey(pem)).export({ type: 'spki', format: 'pem' }).toString()
const rotation = z.strictObject({ tls: z.string().max(23000), token: z.string().max(2048) })

export const carpentersPairingInput = z.strictObject({
  version: z.literal('1'), revision: z.number().int().positive(),
  invitation: z.strictObject({ code: z.string().regex(cpCode), challenge: z.string().regex(/^[A-Za-z0-9_-]{32}$/),
    audience: z.string().min(1).max(250) }).optional(),
})

type Material = Awaited<ReturnType<ReturnType<typeof vault>['material']>>
type Config = z.infer<typeof storedAppConfig>

export function isCarpentersPaired(config: unknown) {
  return Boolean(storedAppConfig.safeParse(config).data?.cpPairing)
}


export function cpSession(row: ServiceIdentity, config: Config, material: Material, env: NodeJS.ProcessEnv) {
  if (!row.endpoint || !config.cpPairing) throw conflict()
  const { id: pairing, audience: aud } = config.cpPairing
  const allowed = securityZones(env).endpoint(row.zone, row.kind, row.endpoint)
  const target = { url: allowed.url,
    address: (ip: string) => allowed.address(ip) && (!config.pinnedAddresses?.length || config.pinnedAddresses.includes(ip)) }
  return pairedCpClient(target, material.get('CA_TRUST')!, { tenant: row.tenant, pairing, instance: row.id, aud },
    material.get(proofKind)!)
}

function account(receipt: CpReceipt) {
  return { issuer: receipt.issuer, audience: receipt.audience, tenant: receipt.tenantId, service: receipt.serviceId,
    token: receipt.tokenId, serviceGrantVersion: receipt.serviceGrantVersion, tokenGrantVersion: receipt.tokenGrantVersion }
}

async function saveBearer(tx: Tx, row: ServiceIdentity, receipt: CpReceipt, token: string, env: NodeJS.ProcessEnv, actor?: string) {
  const current = await tx.serviceCredential.findUnique({ where: { serviceId_kind: { serviceId: row.id, kind: 'APP_BEARER' } } })
  await vault(tx, env).write(row, { kind: 'APP_BEARER', revision: current?.revision ?? 0, value: token, expiresAt: receipt.expiresAt }, actor)
}

export async function pairCarpenters(db: Database, id: string, input: z.infer<typeof carpentersPairingInput>, actor: string, env = process.env) {
  if (env.SECURITY_APP_PAIRING_ENABLED !== '1' || env.SECURITY_APP_CERTIFICATES_ENABLED !== '1') throw unavailable()
  const prepared = await withPairingIdentity(db, id, 'APP_CP', env, async (tx, row, config) => {
    if (row.state !== 'PENDING') throw conflict()
    if (!input.invitation) {
      if (!config.cpPairing) throw invalid()
      return row.revision
    }
    const parts = cpCode.exec(input.invitation.code)!
    if (parts[1] !== row.tenant || !z.uuid().safeParse(parts[2]).success) throw invalid()
    const cpPairing = { id: parts[2]!, audience: input.invitation.audience }
    if (config.cpPairing) {
      if (config.cpPairing.id !== cpPairing.id || config.cpPairing.audience !== cpPairing.audience) throw conflict()
      return row.revision
    }
    if (config.cp) throw conflict()
    const previous = await tx.serviceCredential.findMany({ where: { serviceId: id, kind: { not: 'CA_TRUST' } } })
    if (previous.some(entry => !entry.revokedAt)) throw conflict()
    const previousRevision = (kind: typeof previous[number]['kind']) => previous.find(entry => entry.kind === kind)?.revision ?? 0
    const store = vault(tx, env)
    await store.material(id, row.revision, ['CA_TRUST'], true)
    const { issued, tls } = await newPairingLeaf(id, clientRole, env)
    await store.write(row, { kind: proofKind, revision: previousRevision(proofKind), value: freshKey() }, actor)
    await store.write(row, { kind: 'DELEGATION_KEY', revision: previousRevision('DELEGATION_KEY'), value: freshKey() }, actor)
    await store.write(row, { kind: 'TLS_CLIENT_KEY', revision: previousRevision('TLS_CLIENT_KEY'), value: tls, expiresAt: issued.expiresAt.toISOString() }, actor)
    await tx.serviceCertificate.create({ data: { ...issued, role: clientRole, serviceId: id, epoch: row.epoch, state: 'CURRENT' } })
    await tx.serviceIdentity.update({ where: { id }, data: { config: { ...config, cpPairing },
      revision: { increment: 1 }, testStatus: 'CP_PREPARED', testedRevision: null } })
    await audit(tx, 'CP_PAIRING_PREPARED', id, row.revision + 1, actor)
    return row.revision + 1
  }, input.revision)

  const acquired = await withPairingIdentity(db, id, 'APP_CP', env, async (tx, row, config) => {
    if (row.state !== 'PENDING' || !config.cpPairing) throw conflict()
    if (config.cp) return row.revision
    const values = await vault(tx, env).material(id, row.revision, ['CA_TRUST', proofKind, 'DELEGATION_KEY', 'TLS_CLIENT_KEY'], true)
    const tls = tlsClientBundle.parse(JSON.parse(values.get('TLS_CLIENT_KEY')!))
    const client = cpSession(row, config, values, env)
    await client.discover(tls)
    const remote = await client.operation('status', tls, 200, cpStatus, {}, undefined, [401])
    if (!remote && !input.invitation) return 'invitation-required' as const
    if (!remote) {
      const claimed = await client.operation('claim', tls, 202, cpStatus, { code: input.invitation!.code,
        challenge: input.invitation!.challenge, proofKey: publicKey(values.get(proofKind)!),
        delegationKey: publicKey(values.get('DELEGATION_KEY')!) })
      if (claimed?.status !== 'claimed') throw cpMismatch()
    }
    if (!remote || remote.status === 'claimed') {
      if (row.testStatus !== 'CP_CLAIMED') {
        await tx.serviceIdentity.update({ where: { id }, data: { testStatus: 'CP_CLAIMED' } })
        await audit(tx, 'CP_PAIRING_CLAIMED', id, row.revision, actor)
      }
      return 'claimed' as const
    }
    if (remote.status !== 'approved' && remote.status !== 'provisioned') throw conflict()
    const receipt = await client.operation(remote.status === 'approved' ? 'exchange' : 'reissue', tls, 201, cpReceipt)
    if (receipt?.status !== 'provisioned' || !receipt.secret) throw cpMismatch()
    client.checkReceipt(receipt)
    await saveBearer(tx, row, receipt, receipt.secret, env, actor)
    await tx.serviceIdentity.update({ where: { id }, data: {
      config: { ...config, cp: account(receipt) }, revision: { increment: 1 }, testStatus: 'CP_PROVISIONED', testedRevision: null,
    } })
    await audit(tx, 'CP_PAIRING_PROVISIONED', id, row.revision + 1, actor)
    return row.revision + 1
  }, prepared)
  if (typeof acquired === 'string') return { state: acquired }

  return withPairingIdentity(db, id, 'APP_CP', env, async (tx, row, config) => {
    if (row.state !== 'PENDING' || !config.cp) throw conflict()
    const values = await vault(tx, env).material(id, row.revision, ['CA_TRUST', proofKind, 'TLS_CLIENT_KEY', 'APP_BEARER'], true)
    const tls = tlsClientBundle.parse(JSON.parse(values.get('TLS_CLIENT_KEY')!))
    const token = values.get('APP_BEARER')!
    const client = cpSession(row, config, values, env)
    const receipt = await client.operation('verify', tls, 200, cpReceipt, {}, token)
    if (!receipt?.verifiedAt || receipt.serviceId !== config.cp.service ||
        (receipt.status !== 'active' && receipt.status !== 'provisioned')) throw cpMismatch()
    client.checkReceipt(receipt, token)
    const status = receipt.status === 'active' ? 'CP_ACTIVE' : 'CP_VERIFIED'
    if (row.testStatus !== status) {
      await tx.serviceIdentity.update({ where: { id }, data: { config: { ...config, cp: account(receipt) }, testStatus: status } })
      await audit(tx, 'CP_PAIRING_VERIFIED', id, row.revision, actor)
    }
    return { state: receipt.status === 'active' ? 'paired' : 'verified' }
  }, acquired)
}

export async function rotateCarpenters(db: Database, id: string, revision: number, env = process.env, actor?: string) {
  if (env.SECURITY_APP_PAIRING_ENABLED !== '1' || env.SECURITY_APP_CERTIFICATES_ENABLED !== '1') throw unavailable()
  await withPairingIdentity(db, id, 'APP_CP', env, async (tx, row, config) => {
    if (row.state !== 'ACTIVE' || !config.cp || !config.cpPairing) throw conflict()
    const staged = await tx.serviceCredential.findUnique({ where: { serviceId_kind: { serviceId: id, kind: stagedKind } } })
    if (staged && !staged.revokedAt && staged.expiresAt && staged.expiresAt > new Date()) return
    const current = await tx.serviceCertificate.findFirst({ where: { serviceId: id, role: clientRole, state: 'CURRENT' } })
    if (!current || current.expiresAt.getTime() - Date.now() >
        Math.min(8 * 3600000, (current.expiresAt.getTime() - current.validFrom.getTime()) / 3)) throw conflict()
    const store = vault(tx, env)
    const values = await store.material(id, revision, ['CA_TRUST', proofKind, 'TLS_CLIENT_KEY', 'APP_BEARER'])
    const tls = tlsClientBundle.parse(JSON.parse(values.get('TLS_CLIENT_KEY')!))
    const token = values.get('APP_BEARER')!
    const client = cpSession(row, config, values, env)
    const remote = await client.operation('status', tls, 200, cpReceipt, {}, token)
    if (remote?.status !== 'active' || remote.serviceId !== config.cp.service) throw cpMismatch()
    client.checkReceipt(remote, token)
    // An interrupted response may have left an unconfirmed issuance at CP. CP rejects recovery if none exists.
    const recovered = await client.operation('recover', tls, 200, cpReceipt, { revision: remote.revision }, token, [409])
    if (recovered) client.checkReceipt(recovered, token)
    const { issued, tls: nextTls } = await newPairingLeaf(id, clientRole, env)
    const receipt = await client.operation('rotate', tls, 201, cpReceipt, {
      revision: recovered?.revision ?? remote.revision, expiresInDays: 30, overlapMinutes: 15, fingerprint: issued.fingerprint,
    }, token)
    if (receipt?.status !== 'rotation-pending' || !receipt.secret || !receipt.verifyBy || receipt.serviceId !== config.cp.service) throw cpMismatch()
    client.checkReceipt(receipt)
    await tx.serviceCertificate.updateMany({ where: { serviceId: id, role: clientRole, state: 'STAGED' }, data: { state: 'REVOKED' } })
    await tx.serviceCertificate.create({ data: { ...issued, serviceId: id, epoch: row.epoch, state: 'STAGED' } })
    // Keep the receipt durable past verifyBy so a verified generation can be recovered after a Harness restart.
    await store.write(row, { kind: stagedKind, revision: staged?.revision ?? 0,
      value: JSON.stringify({ tls: nextTls, token: receipt.secret }), expiresAt: issued.expiresAt.toISOString() }, actor)
    await audit(tx, 'CP_ROTATION_STAGED', id, revision, actor)
  }, revision)

  const result = await withPairingIdentity(db, id, 'APP_CP', env, async (tx, row, config) => {
    if (row.state !== 'ACTIVE' || !config.cp) throw conflict()
    const store = vault(tx, env)
    const values = await store.material(id, revision, ['CA_TRUST', proofKind, stagedKind])
    const staged = rotation.parse(JSON.parse(values.get(stagedKind)!))
    const tls = tlsClientBundle.parse(JSON.parse(staged.tls))
    const fingerprint = certFingerprint(new X509Certificate(tls.certificate))
    const cert = await tx.serviceCertificate.findUniqueOrThrow({ where: { fingerprint, serviceId: id, state: 'STAGED' } })
    const client = cpSession(row, config, values, env)
    const receipt = await client.operation('verify', tls, 200, cpReceipt, {}, staged.token, [401, 409])
    const entry = await tx.serviceCredential.findUniqueOrThrow({ where: { serviceId_kind: { serviceId: id, kind: stagedKind } } })
    if (!receipt) {
      await store.revoke(id, entry.id, entry.revision, actor)
      await tx.serviceCertificate.update({ where: { fingerprint, serviceId: id, state: 'STAGED' }, data: { state: 'REVOKED' } })
      await audit(tx, 'CP_ROTATION_REJECTED', id, revision, actor)
      return null
    }
    if (!receipt.verifiedAt || receipt.status !== 'active' || receipt.serviceId !== config.cp.service) throw cpMismatch()
    client.checkReceipt(receipt, staged.token)
    const current = await tx.serviceCredential.findUniqueOrThrow({ where: { serviceId_kind: { serviceId: id, kind: 'TLS_CLIENT_KEY' } } })
    await saveBearer(tx, row, receipt, staged.token, env, actor)
    await store.write(row, { kind: 'TLS_CLIENT_KEY', revision: current.revision, value: staged.tls, expiresAt: cert.expiresAt.toISOString() }, actor)
    await store.revoke(id, entry.id, entry.revision, actor)
    await tx.serviceCertificate.updateMany({ where: { serviceId: id, role: clientRole, state: 'CURRENT' },
      data: { state: 'PREVIOUS', retireAt: new Date(Date.now() + overlap) } })
    await tx.serviceCertificate.update({ where: { fingerprint }, data: { state: 'CURRENT' } })
    await tx.serviceIdentity.update({ where: { id }, data: { config: { ...config, cp: account(receipt) },
      revision: { increment: 1 }, testedRevision: row.testedRevision === row.revision ? row.revision + 1 : null } })
    await audit(tx, 'CP_ROTATION_COMPLETED', id, revision + 1, actor)
    return { fingerprint, expiresAt: cert.expiresAt, role: clientRole, state: 'CURRENT' as const }
  }, revision)
  if (!result) throw conflict()
  return result
}
