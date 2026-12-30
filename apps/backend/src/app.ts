import express from 'express'
import type { Config } from './config.js'
import type { Database } from './db/client.js'
import { ApiError, handleError } from './http/errors.js'
import { requestContext } from './http/middleware.js'
import { createApiRouter } from './http/router.js'
import { createCompute } from './modules/compute/index.js'
import { createAgentGateway } from './modules/agents/gateway.js'
import { createEnrollment } from './modules/enrollment/router.js'
import { readAgentsConfig, type AgentConfig } from './modules/agents/config.js'

function application(register: (app: express.Express) => void) {
  const app = express()
  app.disable('x-powered-by')
  // Die Anfrage-ID steht damit in allen Routen und auch bei 404-Antworten zur Verfügung.
  app.use(requestContext)
  register(app)
  app.use((_req, _res, next) => next(new ApiError(404, 'NOT_FOUND', 'Route not found.')))
  app.use(handleError)
  return app
}

// Die App lässt sich in Tests zusammenstellen, bevor ein HTTP-Port gebunden wird.
export function createApp(
  config: Config, db: Database, isShuttingDown = () => false, compute = createCompute(db),
  agents = readAgentsConfig(compute.policy), callbackReady = () => !agents,
) {
  return application((app) => app.use('/api', createApiRouter(config, db, isShuttingDown, compute, agents, callbackReady)))
}

export function createAgentGatewayApp(db: Database, agents: AgentConfig, accepting: () => boolean, stopping: () => boolean) {
  return application((app) => app.use('/api/agent-gateway', createAgentGateway(db, agents, accepting, stopping)))
}

export function createEnrollmentApp(db: Database, env: NodeJS.ProcessEnv) {
  return application((app) => app.use('/enrollment', createEnrollment(db, env)))
}
