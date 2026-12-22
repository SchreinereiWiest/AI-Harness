import { randomUUID } from 'node:crypto'
import type { RequestHandler } from 'express'
import type { User } from '@ai-harness/shared'
import { log } from '../logging.js'
import { ApiError } from './errors.js'

declare global {
  namespace Express {
    interface Locals {
      requestId: string
      user?: User
    }
  }
}

export const requestContext: RequestHandler = (req, res, next) => {
  const requestId = randomUUID()
  const started = performance.now()
  res.locals.requestId = requestId
  res.set({
    'X-Request-Id': requestId,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  })

  res.on('finish', () => {
    if (res.statusCode < 400 && ['/api/health', '/api/ready'].includes(req.originalUrl)) return
    log('info', 'request_completed', {
      requestId,
      method: req.method,
      status: res.statusCode,
      durationMs: Math.round(performance.now() - started),
    })
  })
  next()
}

export function requireSameOrigin(origin: string): RequestHandler {
  return (req, _res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || req.get('Origin') === origin) {
      next()
      return
    }
    next(new ApiError(403, 'ORIGIN_FORBIDDEN', 'Request origin is not allowed.'))
  }
}
