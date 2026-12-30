import { log } from '../logging.js'
import { createAppComputeListener } from '../modules/integrations/compute-service.js'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import type { Server as HttpsServer } from 'node:https'
import { createAgentGatewayApp, createApp } from '../app.js'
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
  constructor(readonly listener: 'api' | 'agent_gateway' | 'app_compute') {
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
  const api = createServer(createApp(config, db, isStopping, compute, agents, callbackReady))
  let closing: Promise<void> | undefined

  function close() {
    if (!closing) {
      stopping = true
      gateway?.stopReload()
      closing = Promise.allSettled([drain(api), drain(gateway?.server), drain(appCompute?.server)]).then((results) => {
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
    listener = 'api'
    await once(api.listen(config.PORT, config.HOST), 'listening')
  } catch {
    await close()
    throw new ListenerError(listener)
  }
  return { api, gateway: gateway?.server, appCompute: appCompute?.server, close }
}
