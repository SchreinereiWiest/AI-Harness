import { createApp } from './app.js'
import { readConfig } from './config.js'
import { createDatabase } from './db/client.js'
import { log } from './logging.js'
import { AdminBootstrapError, bootstrapAdmin } from './modules/auth/bootstrap.js'
import { readComputeConfig } from './modules/compute/config.js'
import { createCompute } from './modules/compute/index.js'

async function start() {
  const config = readConfig()
  const computeConfig = readComputeConfig()
  const db = createDatabase(config.DATABASE_URL)
  const compute = createCompute(db, computeConfig)
  try {
    // Bei aktiviertem Bootstrap steht das erste Administratorkonto schon beim HTTP-Start bereit.
    const bootstrap = await bootstrapAdmin(db)
    if (bootstrap) log('info', 'admin_bootstrap', { result: bootstrap })
  } catch (error) {
    await db.$disconnect().catch(() => log('error', 'database_disconnect_failed'))
    throw error
  }

  let stopping = false
  const app = createApp(config, db, () => stopping, compute)
  const server = app.listen(config.PORT, config.HOST, () => {
    compute.monitor.start()
    log('info', 'server_listening', { port: config.PORT })
  })

  function stop(exitCode = 0) {
    if (stopping) return
    stopping = true
    const pollingStopped = compute.monitor.stop()
    log('info', 'server_stopping')
    // Die Frist begrenzt das Herunterfahren auch bei hängenden Anfragen.
    const timeout = setTimeout(() => {
      log('error', 'shutdown_timeout')
      process.exit(1)
    }, 15_000).unref()

    // Laufende HTTP-Anfragen dürfen ihre Datenbankzugriffe vor dem Trennen abschließen.
    server.close(async () => {
      try {
        await pollingStopped
        await db.$disconnect()
        process.exitCode = exitCode
      } catch {
        log('error', 'database_disconnect_failed')
        process.exitCode = 1
      } finally {
        clearTimeout(timeout)
      }
    })
  }

  process.once('SIGINT', () => stop())
  process.once('SIGTERM', () => stop())
  server.once('error', () => {
    log('error', 'server_listen_failed', { port: config.PORT })
    stop(1)
  })
}

try {
  await start()
} catch (error) {
  // Nur die dafür vorgesehenen Konfigurationsmeldungen dürfen unverändert ins Log.
  const expectedError = error instanceof AdminBootstrapError ||
    (error instanceof Error && error.message.startsWith('Invalid or missing configuration:'))
  const message = expectedError
    ? error.message
    : 'Backend startup failed.'
  log('error', 'startup_failed', { message })
  process.exitCode = 1
}
