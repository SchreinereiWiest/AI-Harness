import { randomUUID, randomBytes, createCipheriv, createDecipheriv, createPrivateKey, X509Certificate } from 'node:crypto'
import { z } from 'zod'
import type { CredentialKind, ServiceCredential, ServiceIdentity } from '../../../generated/prisma/client.js'
import type { Database } from '../../db/client.js'
import { designPending } from './pairing/design-protocol.js'
import { ApiError } from '../../http/errors.js'
import { audit, conflict, invalid, securityBootstrap, unavailable, type SecurityDb } from './bootstrap.js'

export const credentialKinds = ['APP_BEARER', 'COMPUTE_BEARER', 'GATEWAY_BEARER', 'DELEGATION_KEY', 'TLS_CLIENT_KEY', 'CA_TRUST'] as const
const bearer = /^[\x21-\x7e]{1,2048}$/
const rotationBundle = z.object({ tls: z.string().max(23000), token: z.string().regex(bearer) })
export const tlsClientBundle = z.strictObject({ key: z.string().max(8000), certificate: z.string().max(15000) })
export const credentialMetadata = { id: true, serviceId: true, kind: true, revision: true, expiresAt: true, revokedAt: true, createdAt: true, lastUsedAt: true } as const
type Binding = Pick<ServiceIdentity, 'id' | 'tenant' | 'kind'>
type Envelope = Pick<ServiceCredential, 'id' | 'kind' | 'revision' | 'expiresAt' | 'keyId' | 'nonce' | 'tag' | 'ciphertext'>

function aad(installation: string, service: Binding, envelope: Pick<Envelope, 'id' | 'kind' | 'revision' | 'expiresAt' | 'keyId'>) {
  return Buffer.from(JSON.stringify([1, installation, service.id, service.tenant, service.kind, envelope.id,
    envelope.kind, envelope.revision, envelope.expiresAt?.toISOString() ?? null, envelope.keyId]))
}

export function seal(key: string, installation: string, service: Binding,
  envelope: Omit<Envelope, 'nonce' | 'tag' | 'ciphertext'>, value: Uint8Array): Envelope {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), nonce)
  cipher.setAAD(aad(installation, service, envelope))
  const ciphertext = Buffer.concat([cipher.update(value), cipher.final()])
  return { ...envelope, nonce, ciphertext, tag: cipher.getAuthTag() }
}

export function unseal(key: string | undefined, installation: string, service: Binding, envelope: Envelope) {
  try {
    if (!key || envelope.nonce.length !== 12 || envelope.tag.length !== 16) throw new Error()
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key, 'hex'), envelope.nonce)
    decipher.setAAD(aad(installation, service, envelope))
    decipher.setAuthTag(envelope.tag)
    return Buffer.concat([decipher.update(envelope.ciphertext), decipher.final()])
  } catch { throw unavailable() }
}

export function validateCredential(service: Binding, kind: CredentialKind, value: string) {
  try {
    if (kind === 'APP_BEARER' && ['APP_CP', 'APP_HOME', 'APP_DESIGN', 'APP_TRADING', 'APP_GENERIC'].includes(service.kind) && bearer.test(value)) return
    if (kind === 'COMPUTE_BEARER' && service.kind.startsWith('COMPUTE_') && bearer.test(value)) return
    if (kind === 'GATEWAY_BEARER' && service.kind === 'COMPUTE_HERMES' && /^[a-f0-9]{64}$/.test(value)) return
    if (((kind === 'DELEGATION_KEY' && ['APP_CP', 'APP_DESIGN', 'APP_TRADING'].includes(service.kind)) ||
        (kind === 'CP_PAIRING_PROOF' && service.kind === 'APP_CP')) && createPrivateKey(value).asymmetricKeyType === 'ed25519') return
    if (kind === 'TLS_CLIENT_KEY' && /^APP_(CP|HOME|DESIGN|TRADING|GENERIC)$/.test(service.kind)) {
      const pair = tlsClientBundle.parse(JSON.parse(value))
      const leaf = new X509Certificate(pair.certificate)
      if (!leaf.ca && leaf.checkPrivateKey(createPrivateKey(pair.key)) &&
          leaf.keyUsage?.includes('1.3.6.1.5.5.7.3.2') && leaf.validToDate > new Date()) return
    }
    if (kind === 'APP_COMPUTE_DELIVERY' && service.kind === 'APP_COMPUTE_CLIENT' &&
        z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/), generation: z.number().int().positive() })
          .safeParse(JSON.parse(value)).success) return
    if (kind === 'DESIGN_PAIRING' && service.kind === 'APP_DESIGN' &&
        designPending.safeParse(JSON.parse(value)).success) return
    if (kind === 'CP_ROTATION' && service.kind === 'APP_CP' || kind === 'TRADING_ROTATION' && service.kind === 'APP_TRADING') {
      const staged = rotationBundle.parse(JSON.parse(value))
      validateCredential(service, 'TLS_CLIENT_KEY', staged.tls)
      return
    }
    if (kind === 'CA_TRUST' && /^(APP|COMPUTE)_/.test(service.kind)) {
      const certs = value.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)
      if (certs?.length && certs.length <= 8 && value.replace(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g, '').trim() === '' &&
        certs.every(cert => new X509Certificate(cert).ca)) return
    }
  } catch { /* Invalid input is reported without the value. */ }
  throw invalid()
}

export const credentialInput = z.strictObject({
  revision: z.number().int().nonnegative(), kind: z.enum(credentialKinds), value: z.string().min(1).max(24000),
  expiresAt: z.iso.datetime().optional(),
})

export function vault(db: SecurityDb, env = process.env) {
  const bootstrap = securityBootstrap(db, env)
  async function write(service: Binding, input: Omit<z.infer<typeof credentialInput>, 'kind'> & { kind: CredentialKind }, actorId?: string) {
    const installation = await bootstrap.installation()
    const ring = bootstrap.keyring()
    validateCredential(service, input.kind, input.value)
    const expiresAt = input.expiresAt ? new Date(input.expiresAt) : null
    if (expiresAt && expiresAt <= new Date()) throw invalid()
    const where = { serviceId_kind: { serviceId: service.id, kind: input.kind } }
    const current = await db.serviceCredential.findUnique({ where, select: credentialMetadata })
    if ((current?.revision ?? 0) !== input.revision) throw conflict()
    const clear = Buffer.from(input.value)
    let encrypted: Envelope
    try {
      encrypted = seal(ring.keys[ring.current]!, installation.id, service, {
        id: current?.id ?? randomUUID(), kind: input.kind, revision: input.revision + 1, expiresAt, keyId: ring.current,
      }, clear)
    } finally { clear.fill(0) }
    const data = { ...encrypted, serviceId: service.id, revokedAt: null, lastUsedAt: null }
    if (!current) {
      if (!(await db.serviceCredential.createMany({ data, skipDuplicates: true })).count) throw conflict()
    } else if (!(await db.serviceCredential.updateMany({ where: { id: current.id, revision: current.revision }, data })).count) {
      throw conflict()
    }
    await audit(db, 'CREDENTIAL_SET', service.id, encrypted.revision, actorId)
    return db.serviceCredential.findUniqueOrThrow({ where, select: credentialMetadata })
  }

  async function revoke(serviceId: string, id: string, revision: number, actorId?: string) {
    await bootstrap.installation()
    const updated = await db.serviceCredential.updateMany({
      where: { serviceId, id, revision, revokedAt: null },
      data: { revokedAt: new Date(), revision: { increment: 1 }, nonce: randomBytes(12), ciphertext: new Uint8Array(), tag: new Uint8Array() },
    })
    if (!updated.count) throw conflict()
    await audit(db, 'CREDENTIAL_REVOKED', serviceId, revision + 1, actorId)
  }

  async function material(serviceId: string, revision: number, kinds: CredentialKind[], pending = false, draining = false) {
    const installation = await bootstrap.installation()
    const service = await db.serviceIdentity.findFirst({ where: { id: serviceId, revision,
      state: draining ? { in: ['ACTIVE', 'DRAINING'] } : pending ? { in: ['PENDING', 'ACTIVE', 'DISABLED'] } : 'ACTIVE' },
    include: { credentials: { where: { kind: { in: kinds }, revokedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] } } } })
    if (!service || service.credentials.length !== kinds.length) {
      throw new ApiError(403, 'SERVICE_CREDENTIAL_UNAVAILABLE', 'The service credential is unavailable.')
    }
    const ring = bootstrap.keyring()
    const result = new Map<CredentialKind, string>()
    for (const credential of service.credentials) {
      const clear = unseal(Object.hasOwn(ring.keys, credential.keyId) ? ring.keys[credential.keyId] : undefined, installation.id, service, credential)
      try { result.set(credential.kind, clear.toString('utf8')) } finally { clear.fill(0) }
    }
    const now = new Date()
    const due = service.credentials.filter(entry => !entry.lastUsedAt || +now - +entry.lastUsedAt >= 300_000)
    if (due.length) await db.serviceCredential.updateMany({
      where: { serviceId, revokedAt: null, OR: due.map(({ id, revision }) => ({ id, revision })) },
      data: { lastUsedAt: now },
    })
    return result
  }

  return { write, revoke, material }
}

export async function rewrapCredentials(db: Database, env = process.env) {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215906)`
    const bootstrap = securityBootstrap(tx, env)
    const { id } = await bootstrap.installation()
    const ring = bootstrap.keyring()
    const rows = await tx.serviceCredential.findMany({ where: { keyId: { not: ring.current }, revokedAt: null },
      include: { service: true }, orderBy: { id: 'asc' }, take: 100 })
    for (const row of rows) {
      const clear = unseal(Object.hasOwn(ring.keys, row.keyId) ? ring.keys[row.keyId] : undefined, id, row.service, row)
      try {
        const { nonce, ciphertext, tag, keyId } = seal(ring.keys[ring.current]!, id, row.service, {
          id: row.id, kind: row.kind, revision: row.revision, expiresAt: row.expiresAt, keyId: ring.current,
        }, clear)
        if (!(await tx.serviceCredential.updateMany({ where: { id: row.id, revision: row.revision, keyId: row.keyId },
          data: { nonce, ciphertext, tag, keyId } })).count) throw conflict()
      } finally { clear.fill(0) }
    }
    await audit(tx, 'KEYRING_REWRAP')
    return rows.length
  })
}
