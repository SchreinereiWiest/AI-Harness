import { setTimeout as wait } from 'node:timers/promises'
import express from 'express'
import { z } from 'zod'
import type { AgentDefinitionView } from '@ai-harness/shared'
import type { Database } from '../../db/client.js'
import { ApiError } from '../../http/errors.js'
import type { createAuth } from '../auth/router.js'
import type { Hermes } from '../../adapters/compute/hermes.js'
import { failureState } from '../../adapters/compute/transport.js'
import { agentId, type AgentConfig } from './config.js'
import { approveTool } from './gateway.js'
import { absent, active, authorizedRunView, createAgentStore, runDetails } from './store.js'
import { isAppOperation } from '../integrations/catalog.js'
import { handshake } from './worker.js'

function id(input: unknown) {
  const result = z.uuid().safeParse(input)
  if (!result.success) throw absent()
  return result.data
}
function key(input: unknown) {
  const result = z.uuid().safeParse(input)
  if (!result.success) throw new ApiError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'A UUID Idempotency-Key is required.')
  return result.data
}
function body<S extends z.ZodType>(schema: S, input: unknown): z.infer<S> {
  const result = schema.safeParse(input)
  if (!result.success) throw new ApiError(400, 'INVALID_AGENT_INPUT', 'Invalid agent request.')
  return result.data
}

export function createAgentsRouter(db: Database, auth: ReturnType<typeof createAuth>, config: AgentConfig | null, runtime: Hermes | null,
  retention: number, origin: string, stopping: () => boolean) {
  const router = express.Router()
  const store = createAgentStore(db, config, retention)
  const streams = new Map<string, number>()
  let checking = false

  function definitionView(value: Awaited<ReturnType<typeof store.definition>>, admin: boolean): AgentDefinitionView[] {
    if (!value || !config) return []
    const available = value.enabled && value.state === 'reachable' && value.healthSignature === config.signature
    if (!available && !admin) return []
    return [{ id: value.id, name: value.name, version: config.pin, model: config.model.name, tools: admin ? config.tools : config.tools.filter(name => !isAppOperation(name)), available,
      ...(admin ? { admin: { enabled: value.enabled, state: value.healthSignature === config.signature ? value.state : 'unchecked',
        checkedAt: value.checkedAt?.toISOString() ?? null, timeoutMs: config.timeoutMs } } : {}) }]
  }

  router.use((req, _res, next) => {
    if ((req.get('Origin') && req.get('Origin') !== origin) || req.get('Sec-Fetch-Site') === 'cross-site') {
      next(new ApiError(403, 'ORIGIN_FORBIDDEN', 'Request origin is not allowed.'))
      return
    }
    next()
  }, auth.requireSession, express.json({ limit: '16kb' }))

  router.get('/definitions', async (_req, res) => {
    res.json(definitionView(await store.definition(), res.locals.user!.role === 'ADMIN'))
  })
  router.put('/definition', auth.requireRole('ADMIN'), async (req, res) => {
    const { name, enabled } = body(z.strictObject({ name: z.string().trim().min(1).max(100), enabled: z.boolean() }), req.body)
    const previous = await store.definition()
    if (!previous) throw absent()
    const changed = await db.agentDefinition.update({ where: { id: agentId }, data: {
      name, enabled, ...(previous.name !== name || previous.enabled !== enabled ? { version: { increment: 1 } } : {}),
    } })
    res.json(definitionView(changed, true))
  })
  router.post('/check', auth.requireRole('ADMIN'), async (_req, res) => {
    if (!config || !runtime || !await store.definition()) throw absent()
    if (checking) throw new ApiError(429, 'AGENT_CHECK_BUSY', 'A runtime check is already in progress.')
    checking = true
    let state: string
    try {
      state = await handshake(runtime, config, AbortSignal.timeout(6000)) ? 'reachable' : 'bridge_unverified'
    } catch (error) {
      state = failureState(error)
    } finally {
      checking = false
    }
    const result = await db.agentDefinition.update({ where: { id: agentId }, data: {
      checkedAt: new Date(), healthSignature: config.signature, state,
    } })
    res.json(definitionView(result, true))
  })
  router.get('/sessions', async (_req, res) => {
    const sessions = await db.agentSession.findMany({ where: { ownerId: res.locals.user!.id },
      select: { id: true, agentId: true, createdAt: true }, orderBy: { createdAt: 'desc' }, take: 50 })
    res.json(sessions)
  })
  router.get('/runs', async (_req, res) => {
    const user = res.locals.user!
    const rows = await db.agentRun.findMany({ where: user.role === 'ADMIN' ? {} : { session: { ownerId: user.id } },
      include: runDetails, orderBy: { createdAt: 'desc' }, take: 50 })
    res.json(await Promise.all(rows.map(row => authorizedRunView(db, row, user.id))))
  })
  router.post('/runs', async (req, res) => {
    const input = body(z.strictObject({ agentId: z.literal(agentId), sessionId: z.uuid().optional(),
      text: z.string().trim().min(1).max(2048).refine((value) => Buffer.byteLength(value) <= 4096) }), req.body)
    const owner = res.locals.user!.id
    const row = await store.enqueue(owner, key(req.get('Idempotency-Key')), { sessionId: input.sessionId, text: input.text })
    res.location('/api/agents/runs/' + row.id).status(202).json(await authorizedRunView(db, row, owner))
  })
  router.get('/runs/:id', async (req, res) => {
    const user = res.locals.user!
    const row = await db.agentRun.findFirst({ where: { id: id(req.params.id),
      ...(user.role === 'ADMIN' ? {} : { session: { ownerId: user.id } }) }, include: runDetails })
    if (!row) throw absent()
    res.json(await authorizedRunView(db, row, user.id))
  })
  router.post('/runs/:id/cancel', async (req, res) => {
    const user = res.locals.user!
    const row = await store.cancel(id(req.params.id), user.id, user.role === 'ADMIN')
    res.json(await authorizedRunView(db, row, user.id))
  })
  router.post('/runs/:id/retry', async (req, res) => {
    const owner = res.locals.user!.id
    const row = await store.enqueue(owner, key(req.get('Idempotency-Key')), { retryOfId: id(req.params.id) })
    res.location('/api/agents/runs/' + row.id).status(202).json(await authorizedRunView(db, row, owner))
  })
  router.delete('/runs/:id/content', async (req, res) => {
    await store.erase(id(req.params.id), res.locals.user!.id)
    res.sendStatus(204)
  })
  router.post('/runs/:id/approvals/:step', async (req, res) => {
    const { accept } = body(z.strictObject({ accept: z.boolean() }), req.body)
    const owner = res.locals.user!.id
    const row = await approveTool(db, id(req.params.id), id(req.params.step), owner, accept)
    res.json(await authorizedRunView(db, row, owner))
  })
  router.get('/runs/:id/events', async (req, res) => {
    const owner = res.locals.user!.id
    const runId = id(req.params.id)
    let row = await store.owned(runId, owner)
    if (!row) throw absent()
    const current = streams.get(owner) ?? 0
    if (current >= 3 || streams.size >= 64) throw new ApiError(429, 'AGENT_STREAM_LIMIT', 'Too many open streams.')
    streams.set(owner, current + 1)
    const close = new AbortController()
    res.on('close', () => close.abort())
    res.set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' })
    res.flushHeaders()
    let last = req.get('Last-Event-ID')
    let ping = Date.now()
    const deadline = ping + 45000
    try {
      while (row && Date.now() < deadline && !stopping() && !close.signal.aborted) {
        if ((await auth.resolveSession(req))?.id !== owner || close.signal.aborted) break
        const revision = String(row.revision)
        if (revision !== last) {
          if (!res.write('id: ' + revision + '\nevent: snapshot\ndata: ' + JSON.stringify(await authorizedRunView(db, row, owner)) + '\n\n')) break
          last = revision
          ping = Date.now()
        } else if (Date.now() - ping >= 10000) {
          if (!res.write(': keepalive\n\n')) break
          ping = Date.now()
        }
        if (!active.includes(row.status)) break
        await wait(600, undefined, { signal: close.signal })
        row = await store.owned(runId, owner)
      }
    } catch {
      // Der gespeicherte Run bleibt unabhängig vom Browser-Stream.
    } finally {
      const remaining = (streams.get(owner) ?? 1) - 1
      if (remaining > 0) streams.set(owner, remaining)
      else streams.delete(owner)
      res.end()
    }
  })
  return router
}
