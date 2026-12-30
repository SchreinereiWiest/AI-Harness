import { loadEnv, readDatabaseUrl } from '../../config.js'
import { createDatabase } from '../../db/client.js'
import { audit, conflict, reconcileRestoredInstallation, securityBootstrap } from './bootstrap.js'
import { rewrapCredentials } from './credentials.js'

loadEnv()
const db = createDatabase(readDatabaseUrl())
try {
  const operation = process.argv[2]
  if (operation === 'initialize') {
    await db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215906)`
      const bootstrap = securityBootstrap(tx)
      const expected = bootstrap.expected()
      bootstrap.keyring()
      const current = await tx.securityInstallation.findFirst()
      if (current) {
        if (current.id !== expected.id || current.fence !== expected.fence) throw conflict()
        return
      }
      if (await tx.serviceIdentity.count() || await tx.serviceGrant.count() || await tx.securityAudit.count()) throw conflict()
      await tx.securityInstallation.create({ data: expected })
      await audit(tx, 'SECURITY_INITIALIZED')
    })
    console.info('Security installation initialized.')
  } else if (operation === 'rewrap') {
    let count = 0
    for (;;) {
      const wrapped = await rewrapCredentials(db)
      count += wrapped
      if (wrapped < 100) break
    }
    console.info('Credentials rewrapped:', count)
  } else if (operation === 'reconcile-restore') {
    await reconcileRestoredInstallation(db)
    console.info('Restore fenced. Operator approval and provider reconciliation are required.')
  } else throw new Error()
} catch {
  console.error('Security operation failed. Verify configuration, database availability and installation state.')
  process.exitCode = 1
} finally {
  await db.$disconnect()
}
