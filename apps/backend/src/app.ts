import express from 'express'
import type { Config } from './config.js'
import type { Database } from './db/client.js'
import { ApiError, handleError } from './http/errors.js'
import { requestContext } from './http/middleware.js'
import { createApiRouter } from './http/router.js'
import { createCompute } from './modules/compute/index.js'

// Die App lässt sich in Tests zusammenstellen, bevor ein HTTP-Port gebunden wird.
export function createApp(
  config: Config, db: Database, isShuttingDown = () => false, compute = createCompute(db),
) {
  const app = express()
  app.disable('x-powered-by')
  // Die Anfrage-ID steht damit in allen Routen und auch bei 404-Antworten zur Verfügung.
  app.use(requestContext)
  app.use('/api', createApiRouter(config, db, isShuttingDown, compute))
  app.use((_req, _res, next) => next(new ApiError(404, 'NOT_FOUND', 'Route not found.')))
  app.use(handleError)
  return app
}
