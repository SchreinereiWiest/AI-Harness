import express from 'express'
import type { CookieOptions, Request, RequestHandler } from 'express'
import { rateLimit } from 'express-rate-limit'
import type { LoginInput, Role, SessionResponse } from '@ai-harness/shared'
import { z } from 'zod'
import type { Config } from '../../config.js'
import { ApiError } from '../../http/errors.js'
import type { createAuthRepository } from './repository.js'
import { verifyPassword } from './password.js'
import { emailSchema, passwordSchema } from './validation.js'

const loginSchema = z.strictObject({ email: emailSchema, password: passwordSchema })
type AuthRepository = ReturnType<typeof createAuthRepository>

export function createAuth(config: Config, repository: AuthRepository) {
  const router = express.Router()
  // TLS kann vor Express enden. Für das Cookie zählt daher das Schema der öffentlichen Adresse.
  const secure = config.APP_ORIGIN.startsWith('https://')
  const cookieName = secure ? '__Host-harness-session' : 'harness-session'
  const cookie: CookieOptions = { httpOnly: true, sameSite: 'lax', secure, path: '/' }
  const ttl = config.SESSION_TTL_HOURS * 60 * 60 * 1000

  function sessionToken(req: Request) {
    const value = req.get('Cookie')?.split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${cookieName}=`))
      ?.slice(cookieName.length + 1)
    return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : undefined
  }

  async function resolveSession(req: Request) {
    const token = sessionToken(req)
    return token ? repository.findSessionUser(token) : undefined
  }

  const requireSession: RequestHandler = async (req, res, next) => {
    const user = await resolveSession(req)
    if (!user) throw new ApiError(401, 'SESSION_REQUIRED', 'Sign in to continue.')
    res.locals.user = user
    next()
  }

  function requireRole(role: Role): RequestHandler {
    return (_req, res, next) => {
      if (res.locals.user?.role !== role) {
        next(new ApiError(403, 'ROLE_REQUIRED', 'You do not have permission for this action.'))
        return
      }
      next()
    }
  }

  // Dieser Handler folgt auf requireSession, das res.locals.user für die Antwort setzt.
  const sendSession: RequestHandler = (_req, res) => {
    res.json({ user: res.locals.user! } satisfies SessionResponse)
  }

  const limitLogin = rateLimit({
    windowMs: 5 * 60_000,
    limit: 30,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    // Das Limit gilt je direkter Gegenstelle. Anfragen über denselben Proxy teilen sich ein Limit.
    validate: { xForwardedForHeader: false, forwardedHeader: false },
    handler: (_req, _res, next) => next(new ApiError(429, 'TOO_MANY_ATTEMPTS', 'Try again later.')),
  })

  router.post('/login', limitLogin, express.json({ limit: '4kb' }), async (req, res) => {
    const input = loginSchema.safeParse(req.body)
    if (!input.success) throw new ApiError(400, 'INVALID_LOGIN', 'Enter a valid email address and password.')
    const { email, password }: LoginInput = input.data
    const account = await repository.findAccount(email)
    const valid = await verifyPassword(password, account?.passwordHash)
    if (!valid || !account) throw new ApiError(401, 'INVALID_CREDENTIALS', 'Incorrect email address or password.')

    const token = await repository.createSession(account.id, ttl, sessionToken(req))
    const { id, role } = account
    res.cookie(cookieName, token, { ...cookie, maxAge: ttl })
    res.json({ user: { id, email, role } } satisfies SessionResponse)
  })

  router.get('/session', requireSession, sendSession)

  router.post('/logout', async (req, res) => {
    // Der Löschvorgang in der Datenbank widerruft die Sitzung serverseitig.
    const token = sessionToken(req)
    if (token) await repository.deleteSession(token)
    res.clearCookie(cookieName, cookie).status(204).end()
  })

  const requirePassword: RequestHandler = async (req, res, next) => {
    const input = passwordSchema.safeParse(req.body?.password)
    if (!input.success) throw new ApiError(403, 'REAUTH_REQUIRED', 'Confirm the account password.')
    const account = await repository.findAccount(res.locals.user!.email)
    if (!await verifyPassword(input.data, account?.passwordHash) || account?.role !== 'ADMIN') {
      throw new ApiError(403, 'REAUTH_REQUIRED', 'Confirm the account password.')
    }
    const { password: _password, ...body } = req.body as Record<string, unknown>
    req.body = body
    next()
  }

  return { router, requireSession, requireRole, sendSession, resolveSession, requirePassword, limitLogin }
}
