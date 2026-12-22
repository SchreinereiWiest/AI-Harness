import express from 'express'
import type { Config } from './config.js'
import type { Database } from './db/client.js'
import { ApiError, handleError } from './http/errors.js'
import { requestContext } from './http/middleware.js'
import { createApiRouter } from './http/router.js'

export function createApp(config: Config, db: Database, isShuttingDown = () => false) {
  const app = express()
  app.disable('x-powered-by')
  app.use(requestContext)
  app.use('/api', createApiRouter(config, db, isShuttingDown))
  app.use((_req, _res, next) => next(new ApiError(404, 'NOT_FOUND', 'Route not found.')))
  app.use(handleError)
  return app
}
