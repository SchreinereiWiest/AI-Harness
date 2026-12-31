import { z } from 'zod'
import type { ArtifactInputRef } from '@ai-harness/shared'
import type { Database } from '../../db/client.js'
import { ApiError } from '../../http/errors.js'
import { checkedPng, maxImageBytes } from '../assistant/png.js'
import { audit, conflict } from '../security/bootstrap.js'
import { digest } from '../security/pki.js'

export const computeScopes = z.enum(['design-library-tagging', 'design-library-embedding'])
export const artifactPolicy = z.strictObject({
  audience: z.string().min(1).max(160), serviceId: z.uuid(), scopes: z.array(computeScopes).min(1).max(2),
})
export const artifactBinding = z.strictObject({
  version: z.literal(1), id: z.uuid(), audience: artifactPolicy.shape.audience, clientId: z.uuid(),
  tenant: z.uuid(), subject: z.string().min(1).max(128), project: z.uuid(), assetId: z.uuid(), assetRevision: z.number().int().positive(),
  assetHash: z.string().regex(/^[a-f0-9]{64}$/), purpose: computeScopes, sha256: z.string().regex(/^[a-f0-9]{64}$/),
  mimeType: z.literal('image/png'), bytes: z.number().int().positive().max(maxImageBytes), dataPolicy: z.literal('LOCAL_ONLY'),
})
export const newArtifactGrant = artifactBinding.extend({ expiresAt: z.iso.datetime() })
const uuid = z.uuid()
export type ArtifactPrincipal = { id: string; ownerId: string; tenant: string; project: string; subject: string; artifacts?: z.infer<typeof artifactPolicy> }
type ArtifactDb = Pick<Database, 'appComputeArtifactGrant'>
const grantFields = { id: true, clientId: true, ownerId: true, binding: true, bindingHash: true,
  expiresAt: true, closedAt: true, jobId: true } as const
const missing = () => new ApiError(404, 'APP_GRANT_UNAVAILABLE', 'The artifact grant is unavailable.')
const expired = () => new ApiError(410, 'APP_GRANT_EXPIRED', 'The artifact grant is closed or expired.')
const denied = () => new ApiError(403, 'APP_GRANT_DENIED', 'The artifact grant does not match the authorized integration.')

function permitted(client: ArtifactPrincipal, binding: z.infer<typeof artifactBinding>) {
  const grant = client.artifacts
  return grant && binding.clientId === grant.serviceId && binding.audience === grant.audience && binding.tenant === client.tenant &&
    binding.project === client.project && binding.subject === client.subject && grant.scopes.includes(binding.purpose)
}

export async function activeArtifact(db: ArtifactDb, client: ArtifactPrincipal, id: unknown, allowClosed = false) {
  const key = uuid.safeParse(id)
  if (!client.artifacts || !key.success) throw missing()
  const row = await db.appComputeArtifactGrant.findFirst({ where: { id: key.data, clientId: client.id, ownerId: client.ownerId },
    select: grantFields })
  if (!row) throw missing()
  const parsed = artifactBinding.safeParse(row.binding)
  if (!parsed.success || !permitted(client, parsed.data)) throw missing()
  if (!allowClosed && (row.closedAt || row.expiresAt <= new Date())) throw expired()
  return { ...row, binding: parsed.data }
}

export function artifactReceipt(row: { id: string; bindingHash: string; expiresAt: Date }) {
  return { version: 1, id: row.id, bindingHash: row.bindingHash, expiresAt: row.expiresAt.toISOString() }
}

export async function putArtifactGrant(db: Database, client: ArtifactPrincipal, id: unknown, raw: unknown) {
  const parsed = newArtifactGrant.safeParse(raw)
  if (!parsed.success || id !== parsed.data.id) throw new ApiError(400, 'APP_GRANT_INVALID', 'The artifact grant payload is invalid.')
  const { expiresAt: stamp, ...binding } = parsed.data
  if (!permitted(client, binding)) throw denied()
  const expiresAt = new Date(stamp)
  if (+expiresAt <= Date.now() || +expiresAt > Date.now() + 120_000) throw expired()
  const bindingHash = digest(JSON.stringify(binding))
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215919)`
    const now = new Date()
    const previous = await tx.appComputeArtifactGrant.findUnique({ where: { id: binding.id }, select: grantFields })
    if (previous) {
      if (previous.clientId !== client.id || previous.ownerId !== client.ownerId || previous.bindingHash !== bindingHash) throw conflict()
      if (previous.closedAt || previous.expiresAt <= now) throw expired()
      return artifactReceipt(previous)
    }
    const active = { closedAt: null, expiresAt: { gt: now } }
    if (await tx.appComputeArtifactGrant.count({ where: { ...active, clientId: client.id } }) >= 8 ||
        await tx.appComputeArtifactGrant.count({ where: active }) >= 64) {
      throw new ApiError(429, 'APP_GRANT_LIMIT', 'The artifact grant limit was reached.')
    }
    const row = await tx.appComputeArtifactGrant.create({ data: {
      id: binding.id, clientId: client.id, ownerId: client.ownerId, binding, bindingHash, expiresAt,
    }, select: grantFields })
    await audit(tx, 'APP_COMPUTE_ARTIFACT_GRANTED', binding.clientId)
    return artifactReceipt(row)
  })
}

export async function uploadArtifact(db: Database, client: ArtifactPrincipal, id: unknown, hash: string | undefined, raw: unknown) {
  const row = await activeArtifact(db, client, id)
  const { binding } = row
  if (!Buffer.isBuffer(raw) || binding.bytes !== raw.length || binding.sha256 !== hash ||
      digest(raw) !== hash || !checkedPng(raw).bytes.equals(raw)) {
    throw new ApiError(400, 'APP_ASSET_INVALID', 'The upload does not match the authorized and normalized image.')
  }
  const changed = await db.appComputeArtifactGrant.updateMany({ where: { id: row.id, bindingHash: row.bindingHash,
    closedAt: null, expiresAt: { gt: new Date() } }, data: { payload: new Uint8Array(raw) } })
  if (!changed.count) throw expired()
  return { id: row.id, revision: 1, sha256: hash, dataPolicy: 'LOCAL_ONLY' }
}

export async function closeArtifact(db: Database, client: ArtifactPrincipal, id: unknown) {
  const row = await activeArtifact(db, client, id, true)
  await db.$transaction(async tx => {
    const changed = await tx.appComputeArtifactGrant.updateMany({ where: { id: row.id, closedAt: null },
      data: { closedAt: new Date(), payload: null } })
    if (changed.count) await audit(tx, 'APP_COMPUTE_ARTIFACT_CLOSED', row.binding.clientId)
  })
  return row.id
}

export async function readAppImage(db: ArtifactDb, jobId: string, ownerId: string, ref: ArtifactInputRef) {
  const row = await db.appComputeArtifactGrant.findUnique({ where: { jobId } })
  const binding = artifactBinding.safeParse(row?.binding)
  if (!row || row.closedAt || row.expiresAt <= new Date() || row.id !== ref.id || ref.revision !== 1 ||
      row.ownerId !== ownerId || !binding.success || binding.data.sha256 !== ref.sha256 || !row.payload) throw missing()
  const payload = Buffer.from(row.payload)
  if (payload.length !== binding.data.bytes || digest(payload) !== ref.sha256) throw missing()
  return payload
}
