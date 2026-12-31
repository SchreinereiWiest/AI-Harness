import { mayReadAppRun, type AppBindings } from '../integrations/policy.js'
import { createHash, randomUUID } from 'node:crypto'
import type { AgentRunView, AgentStatus } from '@ai-harness/shared'
import { Prisma } from '../../../generated/prisma/client.js'
import type { Database } from '../../db/client.js'
import { ApiError } from '../../http/errors.js'
import { createJobStore, json, terminal } from '../inference/store.js'
import { readInferenceConfig } from '../inference/validation.js'
import { agentId, type AgentConfig } from './config.js'

export const active: AgentStatus[] = ['QUEUED', 'RUNNING', 'WAITING_FOR_TOOL', 'WAITING_FOR_APPROVAL', 'CANCEL_REQUESTED']
export type Tx = Prisma.TransactionClient
export const runDetails = { session: { include: { agent: true } }, steps: { orderBy: { createdAt: 'asc' },
  include: { approval: true, job: { select: { status: true, reason: true, held: true } } } } } satisfies Prisma.AgentRunInclude
export type Run = Prisma.AgentRunGetPayload<{ include: typeof runDetails }>

export function fingerprint(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}
export function absent() {
  return new ApiError(404, 'AGENT_NOT_FOUND', 'Agent resource not found.')
}
export function locked<T>(db: Database, work: (tx: Tx) => Promise<T>) {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215902)`
    return work(tx)
  })
}
export function audit(row: Pick<Run, 'events'>, type: string) {
  const events = row.events as unknown as AgentRunView['events']
  return json([...events, { type, at: new Date().toISOString() }].slice(-30))
}

export function view(row: Run, owner: string, operating = false): AgentRunView {
  const own = row.session.ownerId === owner
  const retained = own && !operating && (active.includes(row.status) || Boolean(row.payloadUntil && row.payloadUntil > new Date()))
  return {
    id: row.id, own, agentId: row.session.agentId, agentName: row.session.agent.name, sessionId: row.sessionId,
    status: row.status, revision: row.revision, reason: row.reason, retryOfId: row.retryOfId,
    createdAt: row.createdAt.toISOString(), startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    canRetry: retained && Boolean(row.input) && ['FAILED', 'CANCELLED', 'SUCCEEDED'].includes(row.status),
    text: retained ? row.output : null,
    ...(operating ? { runtimeNodeId: row.runtimeNodeId } : {}),
    runtime: row.runtime as AgentRunView['runtime'],
    events: row.events as unknown as AgentRunView['events'],
    steps: row.steps.map((step) => ({
      id: step.id, kind: step.kind as 'MODEL' | 'TOOL', name: step.name, state: step.job?.status ?? step.state,
      jobId: step.jobId,
      reason: step.job?.reason ?? ((step.state === 'FAILED' || step.state === 'UNKNOWN') &&
        step.result && typeof step.result === 'object' && !Array.isArray(step.result) &&
        typeof step.result.reason === 'string' ? step.result.reason : undefined),
      approval: step.approval ? { state: step.approval.state, expiresAt: step.approval.expiresAt.toISOString() } : undefined,
      ...(retained ? { arguments: step.arguments, result: step.result } : {}),
    })),
  }
}

export async function authorizedRunView(db: Database, row: Run, owner: string, operating = false) {
  return view(row, owner, operating || row.session.ownerId === owner && !await mayReadAppRun(db, owner, row.appBindings))
}

export function createAgentStore(db: Database, config: AgentConfig | null, retentionHours: number) {
  const finish = (row: Run, status: AgentStatus, reason: string | null) => ({
    status, reason, revision: { increment: 1 }, events: audit(row, status),
    finishedAt: new Date(), payloadUntil: new Date(Date.now() + retentionHours * 3600000),
    payload: null, worker: null, leaseUntil: null,
  })
  async function enqueue(tx: Tx, ownerId: string, key: string, input: {
    sessionId?: string; text?: string; retryOfId?: string; exactContext?: boolean; bindings?: AppBindings; runtimeMs?: number; context?: { user: string | null; assistant: string | null }[];
  }) {
    const hash = fingerprint(input)
    const replay = await tx.agentRequestKey.findUnique({ where: { ownerId_key: { ownerId, key } } })
    if (replay) {
      const row = await tx.agentRun.findFirst({ where: { id: replay.runId, session: { ownerId } }, include: runDetails })
      if (!row || row.fingerprint !== hash) throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'The request key was already used.')
      return row
    }
    const definition = config && await tx.agentDefinition.findUnique({ where: { id: agentId } })
    if (!config || !definition?.enabled || definition.healthSignature !== config.signature || definition.state !== 'reachable') {
      throw new ApiError(503, 'AGENT_UNAVAILABLE', 'The agent runtime is unavailable.')
    }
    const before = input.retryOfId && await tx.agentRun.findFirst({
      where: { id: input.retryOfId, session: { ownerId } }, include: runDetails,
    })
    if (input.retryOfId && (!before || Object.keys(before.appBindings as object).length || !view(before, ownerId).canRetry)) throw absent()
    const text = before ? before.input! : input.text!
    const sessionId = before ? before.sessionId : input.sessionId
    const session = sessionId
      ? await tx.agentSession.findFirst({ where: { id: sessionId, ownerId, agentId } })
      : await tx.agentSession.create({ data: { agentId, ownerId } })
    if (!session) throw absent()
    if (sessionId && await tx.agentRun.count({ where: { sessionId: session.id, NOT: { appBindings: { equals: {} } } } })) {
      throw absent()
    }
    const state = { status: { in: active } }
    if (await tx.agentRun.count({ where: { ...state, session: { ownerId } } }) >= 4 ||
        await tx.agentRun.count({ where: state }) >= 64 ||
        await tx.agentRun.count({ where: { ...state, sessionId: session.id } })) {
      throw new ApiError(429, 'AGENT_QUEUE_FULL', 'The agent queue or session is busy.')
    }
    // Unklarer Dispatch darf in derselben Sitzung weder implizit fortgesetzt noch wiederholt werden.
    if (await tx.agentRun.count({ where: { sessionId: session.id, status: 'INTERRUPTED' } })) {
      throw new ApiError(409, 'AGENT_SESSION_INTERRUPTED', 'The previous run state is unknown.')
    }
    const recent = input.context ?? (await tx.agentRun.findMany({ where: { sessionId: session.id, status: 'SUCCEEDED',
        payloadUntil: { gt: new Date() }, ...(before ? { createdAt: { lt: before.createdAt } } : {}) },
      orderBy: { createdAt: 'desc' }, take: 2, select: { input: true, output: true } })).reverse().map(({ input, output }) => ({ user: input, assistant: output }))
    // Verlauf wird begrenzt aus eigenen, noch aufbewahrten Läufen aufgebaut.
    const payload = JSON.stringify({ instruction: 'Antworte standardmäßig auf Deutsch.',
      history: input.exactContext ? recent : recent.map((entry) => ({ user: entry.user?.slice(0, 400), assistant: entry.assistant?.slice(0, 600) })),
      user: text })
    if (Buffer.byteLength(payload) > 8192) {
      throw new ApiError(422, 'CHAT_CONTEXT_LIMIT', 'The agent payload is too large.')
    }
    const id = randomUUID()
    const row = await tx.agentRun.create({ data: {
      id, sessionId: session.id, input: text, payload, idempotencyKey: id, fingerprint: hash, profile: config.signature,
      agentVersion: definition.version, appBindings: input.bindings ? json(input.bindings) : undefined, deadline: new Date(Date.now() + Math.min(config.timeoutMs, input.runtimeMs ?? Infinity)), retryOfId: input.retryOfId,
      events: json([{ at: new Date().toISOString(), type: 'QUEUED' }]),
    }, include: runDetails })
    await tx.agentRequestKey.create({ data: { ownerId, key, runId: row.id } })
    return row
  }
  return {
    async definition() {
      if (!config) return null
      return db.agentDefinition.upsert({ where: { id: agentId }, update: {}, create: { id: agentId, name: 'Hermes' } })
    },
    owned(id: string, owner: string) {
      return db.agentRun.findFirst({ where: { id, session: { ownerId: owner } }, include: runDetails })
    },
    enqueue(ownerId: string, key: string, input: Parameters<typeof enqueue>[3]) {
      return locked(db, (tx) => enqueue(tx, ownerId, key, input))
    },
    async enqueueIn(tx: Tx, ownerId: string, key: string, input: Parameters<typeof enqueue>[3]) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215902)`
      return enqueue(tx, ownerId, key, input)
    },
    claim(worker: string) {
      return locked(db, async (tx) => {
        const now = new Date()
        if (await tx.agentRun.count({ where: { status: { in: active }, leaseUntil: { gt: now } } }) >= 2) return null
        const ready = { status: { in: active }, OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] }
        const continued = await tx.agentRun.findFirst({ where: { ...ready, startedAt: { not: null } },
          orderBy: [{ leaseUntil: { sort: 'asc', nulls: 'first' } }, { updatedAt: 'asc' }] })
        const current = await tx.agentRun.count({ where: { status: { in: active }, startedAt: { not: null } } })
        const row = continued ?? (current < 2 ? await tx.agentRun.findFirst({
          where: { ...ready, startedAt: null }, orderBy: { createdAt: 'asc' },
        }) : null)
        if (!row) return null
        return tx.agentRun.update({ where: { id: row.id }, data: {
          worker, startedAt: row.startedAt ?? now, leaseUntil: new Date(Date.now() + 45000),
        }, include: runDetails })
      })
    },
    async expire() {
      await locked(db, async (tx) => {
        const rows = await tx.agentRun.findMany({ where: { payloadUntil: { lte: new Date() } }, select: { id: true }, take: 64 })
        const ids = rows.map((row) => row.id)
        if (!ids.length) return
        await tx.agentStep.updateMany({ where: { runId: { in: ids } }, data: { arguments: Prisma.DbNull, result: Prisma.DbNull } })
        await tx.agentRun.updateMany({ where: { id: { in: ids } },
          data: { input: null, payload: null, output: null, payloadUntil: null, revision: { increment: 1 } } })
      })
    },
    cancel(id: string, user: string, admin: boolean) {
      return locked(db, async (tx) => {
        const row = await tx.agentRun.findFirst({ where: { id, ...(admin ? {} : { session: { ownerId: user } }) }, include: runDetails })
        if (!row) throw absent()
        if (!active.includes(row.status) || row.status === 'CANCEL_REQUESTED') return row
        const data = row.dispatchAt
          ? { status: 'CANCEL_REQUESTED' as const, reason: 'CANCELLED_BY_USER', revision: { increment: 1 }, events: audit(row, 'CANCEL_REQUESTED') }
          : finish(row, 'CANCELLED', 'CANCELLED_BY_USER')
        await createJobStore(db, readInferenceConfig()).cancelAgentChildren(tx, row.session.ownerId, row.id, 'CANCELLED_BY_USER')
        return tx.agentRun.update({ where: { id }, data, include: runDetails })
      })
    },
    erase(id: string, ownerId: string) {
      return locked(db, async (tx) => {
        const row = await tx.agentRun.findFirst({ where: { id, session: { ownerId }, status: { notIn: active } } })
        if (!row) throw absent()
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215901)`
        const children = await tx.inferenceJob.findMany({ where: { agentStep: { runId: id } }, select: { status: true } })
        if (children.some((child) => !terminal(child.status))) {
          throw new ApiError(409, 'AGENT_CHILD_ACTIVE', 'A child job is still active.')
        }
        await tx.inferenceJob.updateMany({ where: { agentStep: { runId: id } }, data: {
          request: Prisma.DbNull, text: null, embeddings: Prisma.DbNull, toolCalls: Prisma.DbNull,
          payloadUntil: null, revision: { increment: 1 },
        } })
        await tx.agentStep.updateMany({ where: { runId: id }, data: { arguments: Prisma.DbNull, result: Prisma.DbNull } })
        await tx.agentRun.update({ where: { id }, data: {
          input: null, payload: null, output: null, payloadUntil: null, revision: { increment: 1 },
        } })
      })
    },
    finish,
  }
}
