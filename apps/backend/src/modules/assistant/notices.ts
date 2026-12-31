import { Router, json as body } from 'express'
import { z } from 'zod'
import type { Notice, NoticeKind, WorkspacePreferences } from '@ai-harness/shared'
import type { Database } from '../../db/client.js'
import { ApiError } from '../../http/errors.js'
import type { createAuth } from '../auth/router.js'
import { json } from '../inference/store.js'

const preferences = z.strictObject({
  profileId: z.string().regex(/^[a-z][a-z0-9-]{0,47}$/).optional(),
  outputTokens: z.number().int().min(1).max(16384).optional(),
  voice: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/).optional(),
  autoPlayback: z.boolean().optional(),
  completed: z.boolean().default(true), failed: z.boolean().default(true),
  approval: z.boolean().default(true), muted: z.boolean().default(false),
})
const invalid = () => new ApiError(400, 'INVALID_PREFERENCES', 'Invalid workspace preferences.')
const ttl = 30 * 24 * 3600000

export async function workspacePreferences(db: Database, id: string): Promise<WorkspacePreferences> {
  const saved = await db.user.findUniqueOrThrow({ where: { id }, select: { workspacePreferences: true } })
  return preferences.safeParse(saved.workspacePreferences).data ?? preferences.parse({})
}

async function events(db: Database, ownerId: string, setting: WorkspacePreferences) {
  const cutoff = new Date(Date.now() - ttl)
  const statuses = [...(setting.completed ? ['SUCCEEDED' as const] : []),
    ...(setting.failed ? ['FAILED' as const, 'INTERRUPTED' as const] : [])]
  const [jobs, runs, approvals] = await Promise.all([
    db.inferenceJob.findMany({ where: { ownerId, agentStep: null, appArtifactGrant: null, finishedAt: { gte: cutoff }, status: { in: statuses } },
      orderBy: { finishedAt: 'desc' }, take: 100,
      select: { id: true, status: true, finishedAt: true, conversationTurn: { select: { conversationId: true } } } }),
    db.agentRun.findMany({ where: { session: { ownerId }, finishedAt: { gte: cutoff }, status: { in: statuses } },
      orderBy: { finishedAt: 'desc' }, take: 100,
      select: { id: true, status: true, finishedAt: true, conversationTurn: { select: { conversationId: true } } } }),
    setting.approval ? db.agentStep.findMany({ where: { run: { session: { ownerId }, status: 'WAITING_FOR_APPROVAL' },
      approval: { state: 'PENDING', expiresAt: { gt: new Date() } } }, orderBy: { createdAt: 'desc' }, take: 100,
      select: { id: true, createdAt: true, run: { select: { id: true, conversationTurn: { select: { conversationId: true } } } } },
    }) : [],
  ])
  const map = (type: 'job' | 'run', row: Omit<typeof jobs[number], 'status'> & { status: string }) => ({
    id: type + ':' + row.id, kind: (row.status === 'SUCCEEDED' ? 'COMPLETED' : 'FAILED') as NoticeKind,
    task: { id: row.id, type }, conversationId: row.conversationTurn?.conversationId ?? null, at: row.finishedAt!.toISOString(),
  })
  return [...jobs.map((row) => map('job', row)), ...runs.map((row) => map('run', row)),
    ...approvals.map((row) => ({
      id: 'approval:' + row.id, kind: 'APPROVAL' as const, task: { id: row.run.id, type: 'run' as const },
      conversationId: row.run.conversationTurn?.conversationId ?? null, at: row.createdAt.toISOString(),
    })),
  ].sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id)).slice(0, 100)
}

export function createNoticesRouter(db: Database, auth: ReturnType<typeof createAuth>) {
  const router = Router()
  router.use(auth.requireSession, body({ limit: '8kb' }))
  router.get('/preferences', async (_req, res) => res.json(await workspacePreferences(db, res.locals.user!.id)))
  router.put('/preferences', async (req, res) => {
    const input = preferences.safeParse(req.body)
    if (!input.success) throw invalid()
    await db.user.update({ where: { id: res.locals.user!.id }, data: { workspacePreferences: json(input.data) } })
    res.json(input.data)
  })
  router.get('/', async (_req, res) => {
    const id = res.locals.user!.id
    const entries = await events(db, id, await workspacePreferences(db, id))
    const receipts = await db.notificationRead.findMany({ where: { ownerId: id, key: { in: entries.map((entry) => entry.id) } } })
    const known = new Set(receipts.map((row) => row.key))
    res.json(entries.map((entry): Notice => ({ ...entry, read: known.has(entry.id) })))
  })
  router.post('/read', async (req, res) => {
    const input = z.strictObject({ keys: z.array(z.string().max(48)).min(1).max(100) }).safeParse(req.body)
    if (!input.success) throw invalid()
    const ownerId = res.locals.user!.id
    const visible = new Set((await events(db, ownerId, await workspacePreferences(db, ownerId))).map((entry) => entry.id))
    const keys = [...new Set(input.data.keys)].filter((key) => visible.has(key))
    await db.$transaction([
      db.notificationRead.deleteMany({ where: { ownerId, readAt: { lt: new Date(Date.now() - ttl) } } }),
      db.notificationRead.createMany({ data: keys.map((key) => ({ ownerId, key })), skipDuplicates: true }),
    ])
    res.sendStatus(204)
  })
  return router
}
