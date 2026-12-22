import type { ApiErrorResponse } from '@ai-harness/shared'
import type { ErrorRequestHandler } from 'express'
import { Prisma } from '../../generated/prisma/client.js'
import { log } from '../logging.js'

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message)
  }
}

export const handleError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) {
    // Hat die Antwort schon begonnen, übernimmt Express die Behandlung der Verbindung.
    next(new Error('Response already started'))
    return
  }

  // Feste API-Meldungen halten Eingabedaten und interne Informationen aus Fehlerantworten heraus.
  let failure: ApiError
  if (error instanceof ApiError) {
    failure = error
  } else if (error?.type === 'entity.parse.failed') {
    failure = new ApiError(400, 'INVALID_JSON', 'Invalid JSON body.')
  } else if (error?.type === 'entity.too.large') {
    failure = new ApiError(413, 'BODY_TOO_LARGE', 'Request body is too large.')
  } else if (error?.type === 'charset.unsupported' || error?.type === 'encoding.unsupported') {
    failure = new ApiError(415, 'UNSUPPORTED_ENCODING', 'Unsupported request encoding.')
  } else if (
    error instanceof Prisma.PrismaClientInitializationError ||
    (error instanceof Prisma.PrismaClientKnownRequestError &&
      ['P1001', 'P1002', 'P1017', 'P2024', 'P2021'].includes(error.code))
  ) {
    failure = new ApiError(503, 'DATABASE_UNAVAILABLE', 'Database is unavailable.')
  } else {
    failure = new ApiError(500, 'INTERNAL_ERROR', 'An unexpected error occurred.')
  }

  if (failure.status >= 500) {
    log('error', 'request_failed', { requestId: res.locals.requestId, code: failure.code })
  }
  res.status(failure.status).json({
    error: { code: failure.code, message: failure.message, requestId: res.locals.requestId },
  } satisfies ApiErrorResponse)
}
