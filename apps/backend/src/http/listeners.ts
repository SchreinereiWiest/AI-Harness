import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { createServer as httpsServer } from 'node:https'
import { createSecureContext } from 'node:tls'
import { log } from '../logging.js'
import { createAppComputeListener } from '../modules/integrations/compute-service.js'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import type { Server as HttpsServer } from 'node:https'
import { createAgentGatewayApp, createApp, createEnrollmentApp } from '../app.js'
import type { Config } from '../config.js'
import type { Database } from '../db/client.js'
import { readAgentsConfig } from '../modules/agents/config.js'
import type { ComputeModule } from '../modules/compute/index.js'
import { createGatewayTlsServer, readGatewayTlsConfig } from './gateway-tls.js'

function drain(server?: Server | HttpsServer) {
  return new Promise<void>((resolve, reject) => {
    if (!server?.listening) return resolve()
    server.close((error) => error ? reject(error) : resolve())
  })
}

export class ListenerError extends Error {
  constructor(readonly listener: 'api' | 'agent_gateway' | 'app_compute' | 'enrollment') {
    super('Listener could not bind: ' + listener)
  }
}

export async function startListeners(config: Config, db: Database, compute: ComputeModule, env = process.env) {
  const agents = readAgentsConfig(compute.policy, env)
  const tls = agents ? readGatewayTlsConfig(config.PORT, env) : null
  let stopping = false
  const isStopping = () => stopping
  const callbackReady = (): boolean => !agents || Boolean(gateway?.ready())
  const gateway = agents && tls ? await createGatewayTlsServer(tls,
    createAgentGatewayApp(db, agents, () => !stopping && callbackReady(), isStopping)) : null
  const appCompute = await createAppComputeListener(db, compute, isStopping, env).catch(() => {
    log('error', 'app_compute_listener_config_invalid')
    return null
  })
  const enrollmentPort = Number(env.SECURITY_ENROLLMENT_PORT)
  const enrollmentHost = env.SECURITY_ENROLLMENT_HOST ?? '127.0.0.1'
  const material = () => ({
    cert: readFileSync(env.SECURITY_ENROLLMENT_CERT_FILE!), key: readFileSync(env.SECURITY_ENROLLMENT_KEY_FILE!),
    ca: readFileSync(env.SECURITY_NODE_CA_FILE!), minVersion: 'TLSv1.2' as const,
  })
  let enrollment: HttpsServer | undefined
  let enrollmentReload: NodeJS.Timeout | undefined
  if (env.SECURITY_ENROLLMENT_PORT) {
    try {
      if (!Number.isInteger(enrollmentPort) || enrollmentPort <= 0 || enrollmentPort > 65535 ||
          [config.PORT, tls?.port, appCompute?.port].includes(enrollmentPort) || !isIP(enrollmentHost)) throw new Error()
      // The bootstrap routes accept an authenticated TLS server connection without a client certificate.
      // Every post-enrollment route validates the actual TLS peer and its current database record.
      enrollment = httpsServer({ ...material(), requestCert: true, rejectUnauthorized: false,
        handshakeTimeout: 8000, requestTimeout: 12000, headersTimeout: 6000, maxHeaderSize: 8192,
        keepAliveTimeout: 1500 }, createEnrollmentApp(db, env))
      enrollment.maxConnections = 80
      enrollmentReload = setInterval(() => {
        try {
          const updated = material()
          createSecureContext(updated)
          enrollment?.setSecureContext(updated)
        } catch { log('error', 'enrollment_tls_reload_failed') }
      }, 15000).unref()
    } catch {
      log('error', 'enrollment_listener_config_invalid')
    }
  }
  const api = createServer(createApp(config, db, isStopping, compute, agents, callbackReady))
  let closing: Promise<void> | undefined

  function close() {
    if (!closing) {
      stopping = true
      gateway?.stopReload()
      appCompute?.stopReload()
      clearInterval(enrollmentReload)
      closing = Promise.allSettled([drain(api), drain(gateway?.server), drain(appCompute?.server), drain(enrollment)]).then((results) => {
        const failed = results.find((result) => result.status === 'rejected')
        if (failed) throw failed.reason
      })
    }
    return closing
  }

  let listener: ListenerError['listener'] = 'api'
  try {
    if (gateway && tls) {
      listener = 'agent_gateway'
      await once(gateway.server.listen(tls.port, tls.host), 'listening')
    }
    if (appCompute) {
      try {
        if ([tls?.port, config.PORT].includes(appCompute.port)) throw new Error('conflicting listener port')
        await once(appCompute.server.listen(appCompute.port, appCompute.host), 'listening')
      } catch {
        log('error', 'app_compute_listener_bind_failed')
      }
    }
    if (enrollment) {
      try { await once(enrollment.listen(enrollmentPort, enrollmentHost), 'listening') } catch {
        clearInterval(enrollmentReload)
        enrollment = undefined
        log('error', 'enrollment_listener_bind_failed')
      }
    }
    listener = 'api'
    await once(api.listen(config.PORT, config.HOST), 'listening')
  } catch {
    await close()
    throw new ListenerError(listener)
  }
  return { api, gateway: gateway?.server, appCompute: appCompute?.server, enrollment, close }
}
