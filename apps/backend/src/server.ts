import { readConfig } from './config.js'
import { createDatabase } from './db/client.js'
import { startCertificateLifecycle } from './modules/security/lifecycle.js'
import { log } from './logging.js'
import { AdminBootstrapError, bootstrapAdmin } from './modules/auth/bootstrap.js'
import { readComputeConfig } from './modules/compute/config.js'
import { createCompute } from './modules/compute/index.js'
import { GatewayTlsError } from './http/gateway-tls.js'
import { ListenerError, startListeners } from './http/listeners.js'

async function start() {
  const config = readConfig()
  const db = createDatabase(config.DATABASE_URL)
  const computeConfig = readComputeConfig(process.env, db)
  const compute = createCompute(db, computeConfig)
  let listeners: Awaited<ReturnType<typeof startListeners>>
  try {
    // Bei aktiviertem Bootstrap steht das erste Administratorkonto schon beim HTTP-Start bereit.
    const bootstrap = await bootstrapAdmin(db)
    if (bootstrap) log('info', 'admin_bootstrap', { result: bootstrap })
    listeners = await startListeners(config, db, compute)
  } catch (error) {
    await db.$disconnect().catch(() => log('error', 'database_disconnect_failed'))
    throw error
  }

  compute.monitor.start()
  const stopCertificates = startCertificateLifecycle(db)
  log('info', 'server_listening', { port: config.PORT })
  const gatewayAddress = listeners.gateway?.address()
  if (gatewayAddress && typeof gatewayAddress !== 'string') {
    log('info', 'agent_gateway_listening', { port: gatewayAddress.port })
  }
  let stopping = false

  function stop(exitCode = 0) {
    if (stopping) return
    stopping = true
    log('info', 'server_stopping')
    // Die Frist begrenzt das Herunterfahren auch bei hängenden Anfragen.
    const timeout = setTimeout(() => {
      log('error', 'shutdown_timeout')
      process.exit(1)
    }, 15_000).unref()

    // Beide Listener und der Monitor beenden laufende Datenbankzugriffe vor dem Trennen.
    void (async () => {
      try {
        const stopped = await Promise.allSettled([listeners.close(), compute.monitor.stop(), stopCertificates()])
        await db.$disconnect()
        if (stopped.some((result) => result.status === 'rejected')) {
          log('error', 'server_drain_failed')
          process.exitCode = 1
        } else process.exitCode = exitCode
      } catch {
        log('error', 'database_disconnect_failed')
        process.exitCode = 1
      } finally {
        clearTimeout(timeout)
      }
    })()
  }

  process.once('SIGINT', () => stop())
  process.once('SIGTERM', () => stop())
  listeners.api.on('error', () => {
    log('error', 'server_listener_failed', { listener: 'api' })
    stop(1)
  })
  listeners.enrollment?.on('error', () => {
    log('error', 'server_listener_failed', { listener: 'enrollment' })
    stop(1)
  })
  listeners.appCompute?.on('error', () => {
    log('error', 'server_listener_failed', { listener: 'app_compute' })
    stop(1)
  })
  listeners.gateway?.on('error', () => {
    log('error', 'server_listener_failed', { listener: 'agent_gateway' })
    stop(1)
  })
}

try {
  await start()
} catch (error) {
  if (error instanceof GatewayTlsError) log('error', 'agent_gateway_tls_startup_rejected', { category: error.category })
  if (error instanceof ListenerError) log('error', 'server_bind_failed', { listener: error.listener })
  // Nur die dafür vorgesehenen Konfigurationsmeldungen dürfen unverändert ins Log.
  const expectedError = error instanceof AdminBootstrapError ||
    (error instanceof Error && error.message.startsWith('Invalid or missing configuration:'))
  const message = expectedError
    ? error.message
    : 'Backend startup failed.'
  log('error', 'startup_failed', { message })
  process.exitCode = 1
}
