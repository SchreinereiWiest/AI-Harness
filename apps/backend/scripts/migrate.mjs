import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const prisma = fileURLToPath(new URL('../node_modules/prisma/build/index.js', import.meta.url))
// Prisma kann Verbindungsdetails ausgeben. Im Container wird nur das Migrationsergebnis protokolliert.
const result = spawnSync(process.execPath, [prisma, 'migrate', 'deploy'], { stdio: 'ignore' })
if (result.status !== 0) {
  console.error('Migration failed. Check the migration connection, privileges and Prisma migration history.')
  process.exitCode = 1
} else {
  console.info('Database migrations are up to date.')
}
