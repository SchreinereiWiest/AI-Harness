import { Router, json } from 'express'
import { rateLimit } from 'express-rate-limit'
import { z } from 'zod'
import type { Database } from '../../db/client.js'
import { ApiError } from '../../http/errors.js'
import { snapshotStreams } from '../../http/snapshots.js'
import type { createAuth } from '../auth/router.js'
import type { ComputeModule } from '../compute/index.js'
import type { AgentConfig } from '../agents/config.js'
import type { InferenceConfig } from '../inference/validation.js'
import { selectionFields } from '../assistant/profiles.js'
import { conversations, summary, turnIsActive } from './store.js'

const uuid = z.uuid()
const mode = z.enum(['DIRECT', 'AGENT'])
const list = z.strictObject({ q: z.string().trim().max(100).optional(), archived: z.enum(['true', 'false']).optional(),
  cursor: z.string().max(70).regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\|[a-f0-9-]{36}$/i).optional() })
function parse<S extends z.ZodType>(schema: S, input: unknown): z.infer<S> {
  const value = schema.safeParse(input)
  if (!value.success) throw new ApiError(400, 'INVALID_CHAT_INPUT', 'Invalid chat request.')
  return value.data
}

export function createConversationsRouter(db: Database, auth: ReturnType<typeof createAuth>, compute: ComputeModule,
  config: AgentConfig | null, inference: InferenceConfig, stopping: () => boolean, origin: string) {
  const router = Router()
  const store = conversations(db, compute, config, inference)
  const stream = snapshotStreams(750)
  const writeLimit = rateLimit({ windowMs: 60_000, limit: 90, skip: (req) => ['GET', 'HEAD', 'OPTIONS'].includes(req.method),
    keyGenerator: (_req, res) => res.locals.user!.id, standardHeaders: 'draft-8', legacyHeaders: false,
    handler: (_req, _res, next) => next(new ApiError(429, 'CHAT_RATE_LIMIT', 'Too many chat changes.')),
  })
  router.use((req, _res, next) => {
    if ((req.get('Origin') && req.get('Origin') !== origin) || req.get('Sec-Fetch-Site') === 'cross-site') {
      next(new ApiError(403, 'ORIGIN_FORBIDDEN', 'Request origin is not allowed.'))
    } else next()
  }, auth.requireSession, writeLimit, json({ limit: '40kb' }))
  router.get('/options', async (_req, res) => { res.json(await store.options(res.locals.user!.id)) })
  router.get('/capabilities', async (_req, res) => { res.json(await store.capabilities()) })
  router.get('/', async (req, res) => {
    const { q, archived, cursor } = parse(list, req.query)
    const [at, after] = cursor?.split('|') ?? []
    const date = at ? new Date(at) : undefined
    if (date && (!Number.isFinite(date.getTime()) || !uuid.safeParse(after).success)) {
      throw new ApiError(400, 'INVALID_CHAT_INPUT', 'Invalid chat cursor.')
    }
    const rows = await db.conversation.findMany({ where: {
      ownerId: res.locals.user!.id, archivedAt: archived === 'true' ? { not: null } : null,
      title: q ? { contains: q, mode: 'insensitive' } : undefined,
      OR: date ? [{ updatedAt: { lt: date } }, { updatedAt: date, id: { lt: after } }] : undefined,
    }, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], take: 26 })
    const page = rows.slice(0, 25)
    const last = page.at(-1)
    res.json({ items: page.map(summary), nextCursor: rows.length > 25 && last ? `${last.updatedAt.toISOString()}|${last.id}` : null })
  })
  router.post('/', async (req, res) => {
    const input = parse(z.strictObject({ id: uuid, mode, forkedFromId: uuid.optional() }), req.body)
    res.status(201).json(await store.create(input.id, res.locals.user!.id, input.mode, input.forkedFromId))
  })
  router.get('/:id', async (req, res) => {
    const id = parse(uuid, req.params.id)
    const owner = res.locals.user!.id
    res.json({ conversation: summary(await store.owned(id, owner)), recent: await store.recent(id, owner) })
  })
  router.patch('/:id', async (req, res) => {
    const input = parse(z.strictObject({ title: z.string().trim().min(1).max(100).optional(), archived: z.boolean().optional() }), req.body)
    res.json(await store.update(parse(uuid, req.params.id), res.locals.user!.id, input))
  })
  router.delete('/:id', async (req, res) => {
    await store.erase(parse(uuid, req.params.id), res.locals.user!.id)
    res.sendStatus(204)
  })
  router.get('/:id/turns', async (req, res) => {
    const { before } = parse(z.strictObject({ before: z.string().regex(/^[1-9]\d{0,8}$/).transform(Number).optional() }), req.query)
    res.json(await store.recent(parse(uuid, req.params.id), res.locals.user!.id, before))
  })
  router.post('/:id/turns', async (req, res) => {
    const input = parse(z.union([z.strictObject({ ...selectionFields, text: z.string().trim().min(1).max(8192), voiceId: uuid.optional(), resultId: uuid.optional(), resultVersion: z.number().int().min(1).max(30).optional() }),
      z.strictObject({ ...selectionFields, action: z.enum(['retry', 'regenerate', 'continue']), turnId: uuid })]), req.body)
    res.status(202).json(await store.submit(parse(uuid, req.params.id), res.locals.user!.id, parse(uuid, req.get('Idempotency-Key')), input))
  })
  router.post('/:id/turns/:turn/cancel', async (req, res) => {
    await store.cancel(parse(uuid, req.params.id), res.locals.user!.id, parse(uuid, req.params.turn))
    res.sendStatus(204)
  })
  router.get('/:id/events', async (req, res) => {
    const id = parse(uuid, req.params.id)
    const user = res.locals.user!
    const read = () => store.newest(id, user.id)
    await stream(req, res, user, () => auth.resolveSession(req), read, await read(), stopping,
      (turn) => !turn || !turnIsActive(turn))
  })
  return router
}
