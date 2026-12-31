import { readFileSync } from 'node:fs'
import { z } from 'zod'
import type { Database } from '../../db/client.js'
import { ApiError } from '../../http/errors.js'

export type SecurityDb = Pick<Database, 'securityInstallation' | 'serviceIdentity' | 'serviceCredential' |
  'serviceCertificate' | 'serviceExchange' | 'serviceGrant' | 'securityAudit'>
export const installationSchema = z.strictObject({ id: z.uuid(), fence: z.uuid() })
export const keyringSchema = z.strictObject({
  current: z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/),
  keys: z.record(z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/), z.string().regex(/^[a-f0-9]{64}$/i)),
}).refine(value => Object.hasOwn(value.keys, value.current) && Object.keys(value.keys).length <= 16)
export const unavailable = () => new ApiError(503, 'SECURITY_BOOTSTRAP_UNAVAILABLE', 'The security bootstrap is unavailable.')
export const conflict = () => new ApiError(409, 'SECURITY_REVISION_CHANGED', 'The security configuration changed. Refresh and retry.')
export const invalid = () => new ApiError(422, 'SECURITY_INPUT_INVALID', 'The configuration does not satisfy the operator policy.')

export function protectedConfig<T>(path: string | undefined, schema: z.ZodType<T>): T {
  try {
    if (!path) throw new Error()
    const content = readFileSync(path)
    if (content.length > 128 * 1024) throw new Error()
    return schema.parse(JSON.parse(content.toString('utf8')))
  } catch {
    throw unavailable()
  }
}

export function securityBootstrap(db: Pick<SecurityDb, 'securityInstallation'>, env = process.env) {
  function expected() {
    return protectedConfig(env.SECURITY_INSTALLATION_FILE, installationSchema)
  }
  async function installation() {
    const bootstrap = expected()
    const record = await db.securityInstallation.findUnique({ where: { id: bootstrap.id } })
    if (!record || record.fence !== bootstrap.fence) throw unavailable()
    return record
  }
  function keyring() {
    return protectedConfig(env.SECURITY_KEYRING_FILE, keyringSchema)
  }
  return { expected, installation, keyring }
}

export function audit(db: Pick<SecurityDb, 'securityAudit'>, event: string, serviceId?: string, revision?: number, actorId?: string) {
  return db.securityAudit.create({ data: { event, serviceId, revision, actorId }, select: { id: true } })
}

export async function reconcileRestoredInstallation(db: Database, env = process.env) {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215906)`
    const bootstrap = securityBootstrap(tx, env)
    const expected = bootstrap.expected()
    bootstrap.keyring()
    const previous = await tx.securityInstallation.findUnique({ where: { id: expected.id } })
    if (!previous || previous.fence === expected.fence) throw conflict()
    const now = new Date()
    await tx.serviceIdentity.updateMany({ where: { state: { not: 'REVOKED' } }, data: {
      state: 'DISABLED', revision: { increment: 1 }, epoch: { increment: 1 }, observedAt: null, testedRevision: null, testStatus: null,
    } })
    await tx.serviceCredential.updateMany({ where: { revokedAt: null }, data: { revokedAt: now, revision: { increment: 1 } } })
    await tx.serviceCertificate.updateMany({ where: { state: { not: 'REVOKED' } }, data: { state: 'REVOKED' } })
    await tx.serviceExchange.updateMany({ where: { expiresAt: { gt: now } }, data: { expiresAt: now } })
    await tx.appComputeGeneration.updateMany({ where: { state: { not: 'REVOKED' } }, data: { state: 'REVOKED' } })
    await tx.appComputeArtifactGrant.updateMany({ where: { closedAt: null }, data: { closedAt: now, payload: null } })
    await tx.serviceGrant.updateMany({ where: { revokedAt: null }, data: { revokedAt: now, revision: { increment: 1 } } })
    await tx.appIntegration.updateMany({ data: { enabled: false, status: 'DISABLED', drain: true, version: { increment: 1 } } })
    await tx.computeNode.updateMany({ data: { enabled: false, inferenceDrain: true } })
    await tx.inferenceJob.updateMany({ where: { status: { in: ['RUNNING', 'CANCEL_REQUESTED'] } },
      data: { status: 'INTERRUPTED', held: true, reason: 'RESTORE_RECONCILIATION_REQUIRED', finishedAt: now, worker: null,
        leaseUntil: null, revision: { increment: 1 } },
    })
    await tx.inferenceJob.updateMany({ where: { status: { in: ['QUEUED', 'WAITING_RESOURCES'] } },
      data: { status: 'CANCELLED', reason: 'RESTORE_RECONCILIATION_REQUIRED', finishedAt: now, worker: null,
        leaseUntil: null, revision: { increment: 1 } },
    })
    await tx.agentRun.updateMany({ where: { status: { in: ['QUEUED', 'RUNNING', 'WAITING_FOR_TOOL', 'WAITING_FOR_APPROVAL', 'CANCEL_REQUESTED'] } },
      data: { status: 'INTERRUPTED', reason: 'RESTORE_RECONCILIATION_REQUIRED', finishedAt: now, worker: null,
        leaseUntil: null, payload: null, revision: { increment: 1 } },
    })
    await tx.session.deleteMany()
    await tx.securityInstallation.update({ where: { id: expected.id }, data: { fence: expected.fence,
      source: 'MANAGED', computeSource: 'MANAGED', revision: { increment: 1 },
    } })
    await audit(tx, 'RESTORE_RECONCILED', undefined, previous.revision + 1)
  }, { timeout: 30000 })
}
