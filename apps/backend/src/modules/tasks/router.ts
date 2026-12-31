import { Router } from 'express'
import { z } from 'zod'
import type { TaskCounts, TaskDetail, TaskScope, TaskStage, TaskSummary, TurnResolution, User } from '@ai-harness/shared'
import { Prisma } from '../../../generated/prisma/client.js'
import type { Database } from '../../db/client.js'
import { ApiError } from '../../http/errors.js'
import { snapshotStreams } from '../../http/snapshots.js'
import type { createAuth } from '../auth/router.js'
import { runDetails, authorizedRunView } from '../agents/store.js'
import { metadata, view as jobView } from '../inference/views.js'

const stages = ['waiting', 'active', 'approval', 'done', 'failed', 'stopped'] as const
const scopeSchema = z.enum(['own', 'global']).default('own')
const taskRef = z.string().regex(/^(job|run):[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i)
const filters = z.strictObject({ scope: scopeSchema, stage: z.enum(stages).optional(),
  source: z.enum(['assistant', 'inference', 'agent']).optional(), type: z.enum(['inference', 'agents', 'embedding', 'chat']).optional(),
  q: z.string().trim().max(100).optional(), node: z.uuid().optional(), model: z.string().trim().max(100).optional(),
  session: z.uuid().optional(), since: z.iso.date().optional(), priority: z.enum(['INTERACTIVE', 'NORMAL']).optional(),
  sort: z.enum(['action', 'recent', 'priority']).default('action'), cursor: z.string().max(160).optional(),
})
const cursorSchema = z.tuple([z.number().int().min(0).max(5), z.iso.datetime(), z.enum(['job', 'run']), z.uuid()])
type Query = z.infer<typeof filters>
type TaskRow = Omit<TaskSummary, 'createdAt' | 'startedAt' | 'finishedAt'> & {
  createdAt: Date; startedAt: Date | null; finishedAt: Date | null; rank: number;
}
const size = 25

function parse<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new ApiError(400, 'INVALID_TASK_FILTER', 'Invalid task request.')
  return parsed.data
}

function checkScope(scope: TaskScope, user: User) {
  if (scope === 'global' && user.role !== 'ADMIN') throw new ApiError(403, 'FORBIDDEN', 'Administrator access is required.')
}

function roots(scope: TaskScope, user: User) {
  const global = scope === 'global'
  return Prisma.sql`
    WITH roots AS (
      SELECT 'job' AS type, j.id, CASE WHEN j.kind = 'EMBED' THEN 'Embedding' ELSE 'Direkte Inferenz' END AS title,
        j.kind::text AS kind, CASE WHEN t.id IS NULL THEN 'inference' ELSE 'assistant' END AS source,
        j.status::text AS status, j.reason, j."createdAt", j."startedAt", j."finishedAt",
        CASE WHEN j.interactive THEN 'INTERACTIVE' ELSE 'NORMAL' END AS priority, j."modelName" AS model,
        ${global ? Prisma.sql`j."nodeName"` : Prisma.sql`NULL::text`} AS node,
        ${global ? Prisma.sql`COALESCE(j."nodeId", j."requestedNodeId")` : Prisma.sql`NULL::uuid`} AS node_id,
        NULL::uuid AS session_id, ${global ? Prisma.sql`NULL::uuid` : Prisma.sql`t."conversationId"`} AS "conversationId"
      FROM "InferenceJob" j LEFT JOIN "ConversationTurn" t ON t."jobId" = j.id
      WHERE NOT EXISTS (SELECT 1 FROM "AgentStep" s WHERE s."jobId" = j.id)
        ${global ? Prisma.empty : Prisma.sql`AND j."ownerId" = ${user.id}::uuid
          AND NOT EXISTS (SELECT 1 FROM "AppComputeArtifactGrant" g WHERE g."jobId" = j.id)`}
      UNION ALL
      SELECT 'run', r.id, a.name, 'AGENT', CASE WHEN t.id IS NULL THEN 'agent' ELSE 'assistant' END,
        r.status::text, r.reason, r."createdAt", r."startedAt", r."finishedAt", NULL::text,
        ${global ? Prisma.sql`r.runtime ->> 'model'` : Prisma.sql`NULL::text`}, NULL::text, NULL::uuid, s.id,
        ${global ? Prisma.sql`NULL::uuid` : Prisma.sql`t."conversationId"`}
      FROM "AgentRun" r JOIN "AgentSession" s ON s.id = r."sessionId"
        JOIN "AgentDefinition" a ON a.id = s."agentId" LEFT JOIN "ConversationTurn" t ON t."runId" = r.id
      ${global ? Prisma.empty : Prisma.sql`WHERE s."ownerId" = ${user.id}::uuid`}
    ), staged AS (
      SELECT *, CASE
        WHEN status IN ('QUEUED', 'WAITING_RESOURCES') THEN 'waiting'
        WHEN status = 'WAITING_FOR_APPROVAL' THEN 'approval'
        WHEN status = 'SUCCEEDED' THEN 'done'
        WHEN status IN ('FAILED', 'INTERRUPTED') THEN 'failed'
        WHEN status = 'CANCELLED' THEN 'stopped'
        ELSE 'active' END AS stage
      FROM roots
    )`
}

function pageCursor(raw: string | undefined) {
  if (!raw) return undefined
  try {
    return cursorSchema.parse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')))
  } catch {
    throw new ApiError(400, 'INVALID_TASK_FILTER', 'Invalid task cursor.')
  }
}

async function list(db: Database, query: Query, user: User) {
  const { scope, stage, source, type, q, node, model, session, since, priority, sort } = query
  if (scope !== 'global' && node) throw new ApiError(403, 'FORBIDDEN', 'Node filters require the operating view.')
  const cursor = pageCursor(query.cursor)
  const rank = sort === 'recent' ? Prisma.sql`0` : sort === 'priority'
    ? Prisma.sql`CASE WHEN stage = 'approval' THEN 0 WHEN priority = 'INTERACTIVE' THEN 1 WHEN priority = 'NORMAL' THEN 2 ELSE 3 END`
    : Prisma.sql`CASE stage WHEN 'approval' THEN 0 WHEN 'active' THEN 1 WHEN 'waiting' THEN 2 ELSE 3 END`
  const kind = type === 'agents' ? Prisma.sql`AND type = 'run'` : type === 'inference' ? Prisma.sql`AND type = 'job'` :
    type ? Prisma.sql`AND kind = ${type === 'embedding' ? 'EMBED' : 'CHAT'}` : Prisma.empty
  const rows = await db.$queryRaw<TaskRow[]>`${roots(scope, user)}, ranked AS (
    SELECT *, ${rank} AS rank FROM staged WHERE TRUE
    ${stage ? Prisma.sql`AND stage = ${stage}` : Prisma.empty}
    ${source ? Prisma.sql`AND source = ${source}` : Prisma.empty} ${kind}
    ${q ? Prisma.sql`AND (strpos(lower(title), lower(${q})) > 0 OR strpos(lower(model), lower(${q})) > 0)` : Prisma.empty}
    ${node ? Prisma.sql`AND node_id = ${node}::uuid` : Prisma.empty}
    ${model ? Prisma.sql`AND strpos(lower(model), lower(${model})) > 0` : Prisma.empty}
    ${session ? Prisma.sql`AND session_id = ${session}::uuid` : Prisma.empty}
    ${since ? Prisma.sql`AND "createdAt" >= ${since}::date` : Prisma.empty}
    ${priority ? Prisma.sql`AND priority = ${priority}` : Prisma.empty}
  ) SELECT type, id, title, kind, source, status, stage, reason, "createdAt", "startedAt", "finishedAt", priority,
      model, node, "conversationId", rank FROM ranked
  ${cursor ? Prisma.sql`WHERE rank > ${cursor[0]} OR (rank = ${cursor[0]} AND
    ("createdAt", type, id) < (${new Date(cursor[1])}::timestamp, ${cursor[2]}, ${cursor[3]}::uuid))` : Prisma.empty}
  ORDER BY rank, "createdAt" DESC, type DESC, id DESC LIMIT ${size + 1}`
  const items = rows.slice(0, size).map(({ rank: _rank, ...row }) => ({ ...row, createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null, finishedAt: row.finishedAt?.toISOString() ?? null }))
  const last = rows[size - 1]
  return { items, nextCursor: rows.length > size ? Buffer.from(JSON.stringify([last.rank, last.createdAt.toISOString(), last.type, last.id])).toString('base64url') : null }
}

async function counts(db: Database, scope: TaskScope, user: User) {
  const rows = await db.$queryRaw<{ stage: TaskStage; total: number }[]>`${roots(scope, user)}
    SELECT stage, COUNT(*)::int AS total FROM staged GROUP BY stage`
  const result: TaskCounts = { waiting: 0, active: 0, approval: 0, done: 0, failed: 0, stopped: 0 }
  for (const { stage, total } of rows) result[stage] = total
  return result
}

async function details(db: Database, refs: string[], scope: TaskScope, user: User): Promise<TaskDetail[]> {
  const own = scope === 'own'
  const jobs = refs.filter((ref) => ref.startsWith('job:')).map((ref) => ref.slice(4))
  const runs = refs.filter((ref) => ref.startsWith('run:')).map((ref) => ref.slice(4))
  const turn = { select: { id: true, conversationId: true, resolution: true, voice: { select: { id: true, sttMs: true, ttsMs: true } } } }
  function links(row: { conversationTurn: { id: string; conversationId: string; resolution: unknown; voice: TaskDetail['voice'] | null } | null }) {
    return {
      conversationId: own ? row.conversationTurn?.conversationId ?? null : null,
      ...(row.conversationTurn ? { resolution: row.conversationTurn.resolution as TurnResolution | undefined,
        ...(own ? { turnId: row.conversationTurn.id, voice: row.conversationTurn.voice ?? undefined } : {}) } : {}),
    }
  }
  const [jobRows, runRows] = await Promise.all([
    jobs.length ? db.inferenceJob.findMany({ where: { id: { in: jobs }, ownerId: own ? user.id : undefined, ...(own ? { appArtifactGrant: null } : {}) },
      select: { ...metadata, conversationTurn: turn } }) : [],
    runs.length ? db.agentRun.findMany({ where: { id: { in: runs }, session: own ? { ownerId: user.id } : undefined },
      include: { ...runDetails, conversationTurn: turn } }) : [],
  ])
  return [
    ...jobRows.map((row): TaskDetail => ({ type: 'job', job: jobView(row, user.id, !own),
      ...links(row) })),
    ...await Promise.all(runRows.map(async (row): Promise<TaskDetail> => ({ type: 'run',
      run: await authorizedRunView(db, row, user.id, !own), ...links(row) }))),
  ]
}

export function createTasksRouter(db: Database, auth: ReturnType<typeof createAuth>, stopping: () => boolean, origin: string) {
  const router = Router()
  const stream = snapshotStreams(3000)
  router.use((req, _res, next) => {
    if ((req.get('Origin') && req.get('Origin') !== origin) || req.get('Sec-Fetch-Site') === 'cross-site') {
      next(new ApiError(403, 'ORIGIN_FORBIDDEN', 'Request origin is not allowed.'))
    } else next()
  }, auth.requireSession)
  router.get('/', async (req, res) => {
    const user = res.locals.user!
    const query = parse(filters, req.query)
    checkScope(query.scope, user)
    res.json(await list(db, query, user))
  })
  router.get('/counts', async (req, res) => {
    const { scope } = parse(z.strictObject({ scope: scopeSchema }), req.query)
    const user = res.locals.user!
    checkScope(scope, user)
    res.json(await counts(db, scope, user))
  })
  router.get('/details', async (req, res) => {
    const { scope, ids } = parse(z.strictObject({ scope: scopeSchema,
      ids: z.string().max(205).transform((value) => [...new Set(value.split(','))]).pipe(z.array(taskRef).min(1).max(5)) }), req.query)
    const user = res.locals.user!
    checkScope(scope, user)
    res.json(await details(db, ids, scope, user))
  })
  router.get('/events', async (req, res) => {
    const user = res.locals.user!
    const query = parse(filters, req.query)
    checkScope(query.scope, user)
    const read = () => list(db, query, user)
    await stream(req, res, user, () => auth.resolveSession(req), read, await read(), stopping)
  })
  return router
}
