import { z } from 'zod'
import type { Database } from '../../db/client.js'
import { hashPassword } from './password.js'
import { emailSchema, passwordSchema } from './validation.js'

const enabledSchema = z.enum(['true', 'false']).default('false')
const credentialsSchema = z.object({
  BOOTSTRAP_ADMIN_EMAIL: emailSchema,
  BOOTSTRAP_ADMIN_PASSWORD: passwordSchema,
})

export class AdminBootstrapError extends Error {}

export async function bootstrapAdmin(db: Database) {
  const enabled = enabledSchema.safeParse(process.env.BOOTSTRAP_ADMIN)
  if (!enabled.success) throw new AdminBootstrapError('BOOTSTRAP_ADMIN must be true or false.')
  // Der deaktivierte Bootstrap beendet sich vor der Prüfung der Zugangsdaten und dem DB-Zugriff.
  if (enabled.data === 'false') return undefined

  const credentials = credentialsSchema.safeParse(process.env)
  if (!credentials.success) {
    const keys = credentials.error.issues.map((issue) => issue.path.join('.'))
    throw new AdminBootstrapError(`Invalid or missing admin bootstrap configuration: ${keys.join(', ')}`)
  }

  const { BOOTSTRAP_ADMIN_EMAIL: email, BOOTSTRAP_ADMIN_PASSWORD: password } = credentials.data
  const result = await db.$transaction(async (transaction) => {
    // Die Transaktionssperre lässt gleichzeitig startende Instanzen nacheinander prüfen und anlegen.
    await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('ai-harness-admin-bootstrap'))`
    const administrator = await transaction.user.findFirst({ where: { role: 'ADMIN' }, select: { id: true } })
    if (administrator) return 'already_configured'

    // Bei bereits vergebener E-Mail liefert der Insert count = 0. Das führt zur Meldung unten.
    const { count } = await transaction.user.createMany({
      data: { email, role: 'ADMIN', passwordHash: await hashPassword(password) },
      skipDuplicates: true,
    })
    return count === 1 ? 'created' : 'email_in_use'
  }).catch(() => {
    throw new AdminBootstrapError('Admin bootstrap failed. Check database connectivity and migrations.')
  })

  if (result === 'email_in_use') {
    throw new AdminBootstrapError('Admin bootstrap email is already assigned to a user.')
  }
  return result
}
