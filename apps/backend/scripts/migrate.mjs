import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// Keep database endpoints and connection details out of container logs.
const prisma = fileURLToPath(new URL('../node_modules/prisma/build/index.js', import.meta.url))
const result = spawnSync(process.execPath, [prisma, 'migrate', 'deploy'], { stdio: 'ignore' })
if (result.status !== 0) {
  console.error('Migration failed. Check the migration connection, privileges and Prisma migration history.')
  process.exitCode = 1
} else {
  console.info('Database migrations are up to date.')
}
