import { assertRenderTurn } from './render.js'
import { assertVisionInput } from './vision.js'
import { createHash } from 'node:crypto'
import type { AgentToolCall, InferenceRequest, ScheduledInference, JobEvent, JobStatus } from '@ai-harness/shared'
import { Prisma } from '../../../generated/prisma/client.js'
import type { Database } from '../../db/client.js'
import { ApiError } from '../../http/errors.js'
import type { ProviderUsage } from '../../adapters/compute/inference.js'
import { routeJob, type Snapshot } from './routing.js'
import { inferenceConfiguration } from '../compute/registry.js'
import { parseScheduledInference, type InferenceConfig } from './validation.js'

export const queued = ['QUEUED', 'WAITING_RESOURCES'] as const
export const running = ['RUNNING', 'CANCEL_REQUESTED'] as const
const queuedOrRunning = [...queued, ...running]
const leaseMs = 20_000
type Row = NonNullable<Awaited<ReturnType<Database['inferenceJob']['findUnique']>>>
type Transaction = Prisma.TransactionClient

export function json(value: object) {
  return value as unknown as Prisma.InputJsonValue
}

export function timeline(row: Pick<Row, 'events'>): JobEvent[] {
  return row.events as unknown as JobEvent[]
}

function transition(previous: Pick<Row, 'events'>, status: JobStatus, reason: string | null, now: Date, phases: string[] = []) {
  const at = now.toISOString()
  return {
    status, reason, revision: { increment: 1 },
    events: json([...timeline(previous), ...phases.map((phase) => ({ status, reason: phase, at })), { status, reason, at }].slice(-30)),
  }
}

export function terminal(status: JobStatus) {
  return !queuedOrRunning.some((active) => active === status)
}

export function createJobStore(db: Database, config: InferenceConfig) {
  const retention = config.INFERENCE_RETENTION_HOURS * 3600000
  function locked<T>(work: (tx: Transaction) => Promise<T>) {
    return db.$transaction(async (tx) => {
      // Aufnahme, Claim und Freigabe teilen dieselbe transaktionale Sperre über alle Prozesse.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215901)`
      return work(tx)
    })
  }
  function finalFields(row: Row, status: JobStatus, reason: string | null, now: Date, held = false) {
    return {
      ...transition(row, status, reason, now), finishedAt: now, payloadUntil: new Date(now.getTime() + retention),
      worker: null, leaseUntil: null, held, reservedMiB: held ? row.reservedMiB : null,
    }
  }

  async function retainedRequest(tx: Transaction, row: Row) {
    if (row.kind !== 'CHAT' || !row.request || !await tx.conversationTurn.findUnique({ where: { jobId: row.id }, select: { id: true } })) return undefined
    const input = parseScheduledInference(row.request)
    if (input.kind !== 'CHAT' || 'agent' in input) return undefined
    return json({ ...input, messages: input.messages.slice(-1) })
  }

  async function recover(tx: Transaction, now: Date) {
    const expired = await tx.inferenceJob.findMany({
      where: { OR: [
        { status: { in: [...queued] }, waitingUntil: { lte: now } },
        { status: { in: [...running] }, leaseUntil: { lte: now } },
      ] },
    })
    for (const row of expired) {
      const wasRunning = running.some((status) => status === row.status)
      await tx.inferenceJob.updateMany({
        where: { id: row.id, status: row.status, ...(wasRunning ? { leaseUntil: { lte: now } } : {}) },
        data: { ...finalFields(row, wasRunning ? 'INTERRUPTED' : 'FAILED', wasRunning ? 'LEASE_EXPIRED' : 'QUEUE_TIMEOUT', now, wasRunning),
          request: await retainedRequest(tx, row) },
      })
    }
    await tx.inferenceModelSwitch.deleteMany({ where: { job: { status: { notIn: [...queued] } } } })
    const expiredResults = { OR: [
      { job: { status: { notIn: [...queuedOrRunning] }, OR: [{ payloadUntil: null }, { payloadUntil: { lte: now } }] } },
      { run: { status: { in: ['SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED'] as const },
        OR: [{ payloadUntil: null }, { payloadUntil: { lte: now } }] } },
    ] } satisfies Prisma.ConversationTurnWhereInput
    await tx.resultArtifact.deleteMany({ where: { turn: expiredResults } })
    await tx.voiceTurn.deleteMany({ where: { OR: [
      { turnId: null, createdAt: { lt: new Date(now.getTime() - retention) } }, { turn: expiredResults },
    ] } })
    await tx.inferenceJob.updateMany({
      where: { payloadUntil: { lte: now } },
      data: { request: Prisma.DbNull, text: null, embeddings: Prisma.DbNull, toolCalls: Prisma.DbNull, payloadUntil: null, revision: { increment: 1 } },
    })
  }

  async function enqueue(tx: Transaction, ownerId: string, key: string, input: ScheduledInference, retryOfId?: string,
    budget?: { waitingUntil: Date; runUntil: Date }, privateArtifact = false) {
    const now = new Date()
    const fingerprint = createHash('sha256').update(JSON.stringify({ input, retryOfId })).digest('hex')
    const previous = await tx.inferenceJob.findUnique({ where: { ownerId_idempotencyKey: { ownerId, idempotencyKey: key } } })
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'The request key was already used.')
      return previous
    }
    if (input.kind === 'RENDER') await assertRenderTurn(tx, ownerId, input.turnId)
    const image = input.kind === 'VISION' ? input.image :
      input.kind === 'MULTIMODAL_EMBED' && input.value.modality === 'image' ? input.value.image : undefined
    if (image && !privateArtifact) await assertVisionInput(tx, ownerId, image)
    await recover(tx, now)
    const active = { status: { in: [...queuedOrRunning] } }
    if (await tx.inferenceJob.count({ where: { ...active, ownerId } }) >= 8 ||
        await tx.inferenceJob.count({ where: active }) >= 200) {
      throw new ApiError(429, 'INFERENCE_QUEUE_FULL', 'The inference queue is full.')
    }
    return tx.inferenceJob.create({ data: {
      ownerId, idempotencyKey: key, fingerprint, inputFileId: privateArtifact ? undefined : image?.id, kind: input.kind, routing: input.routing,
      interactive: input.kind === 'CHAT', requestedNodeId: input.model.nodeId,
      modelName: input.model.name, modelDigest: input.model.digest, request: json(input), retryOfId,
      createdAt: now, nextCheckAt: now, runUntil: budget?.runUntil,
      waitingUntil: new Date(Math.min(now.getTime() + config.INFERENCE_QUEUE_MS, budget?.waitingUntil.getTime() ?? Infinity)),
      events: json([{ status: 'QUEUED', reason: null, at: now.toISOString() }]),
    } })
  }
  async function cancel(tx: Transaction, row: Row, reason: string) {
    if (terminal(row.status) || row.status === 'CANCEL_REQUESTED') return row
    const now = new Date()
    if (row.status !== 'RUNNING') await tx.inferenceModelSwitch.deleteMany({ where: { jobId: row.id } })
    return tx.inferenceJob.update({ where: { id: row.id }, data: row.status === 'RUNNING'
      ? transition(row, 'CANCEL_REQUESTED', reason, now)
      : { ...finalFields(row, 'CANCELLED', reason, now), request: await retainedRequest(tx, row) } })
  }

  async function configurationCurrent(tx: Transaction, node: Snapshot['node']) {
    const [current] = await tx.$queryRaw<Array<{ updatedAt: Date }>>`
      SELECT "updatedAt" FROM "ComputeNode" WHERE id = ${node.id}::uuid FOR UPDATE
    `
    return current?.updatedAt.getTime() === node.updatedAt.getTime()
  }

  return {
    enqueue(ownerId: string, key: string, input: InferenceRequest, retryOfId?: string) {
      return locked((tx) => enqueue(tx, ownerId, key, input, retryOfId))
    },
    async enqueueIn(tx: Transaction, ownerId: string, key: string, input: InferenceRequest, retryOfId?: string) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215901)`
      return enqueue(tx, ownerId, key, input, retryOfId)
    },
    async enqueueArtifact(tx: Transaction, ownerId: string, key: string, input: InferenceRequest, expiresAt: Date) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215901)`
      return enqueue(tx, ownerId, key, input, undefined, { waitingUntil: expiresAt, runUntil: expiresAt }, true)
    },
    async enqueueAgent(tx: Transaction, ownerId: string, key: string, input: Extract<ScheduledInference, { agent: true }>,
      budget?: { waitingUntil: Date; runUntil: Date }) {
      // Kind und Step werden in derselben Transaktion registriert. Die M2-Sperre bleibt zuständig.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215901)`
      return enqueue(tx, ownerId, key, input, undefined, budget)
    },
    async cancelAgentChildren(tx: Transaction, ownerId: string, runId: string, reason: string) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215901)`
      const children = await tx.inferenceJob.findMany({ where: {
        ownerId, agentStep: { runId }, status: { in: [...queued, 'RUNNING'] },
      } })
      for (const row of children) await cancel(tx, row, reason)
    },
    claim(worker: string, snapshots: Snapshot[]) {
      return locked(async (tx) => {
        const now = new Date()
        await recover(tx, now)
        const jobs = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM "InferenceJob"
          WHERE status IN ('QUEUED', 'WAITING_RESOURCES') AND "nextCheckAt" <= ${now}
          ORDER BY "createdAt" - CASE WHEN interactive THEN interval '20 seconds' ELSE interval '0' END, id
          LIMIT 20
        `
        if (!jobs.length) return null
        const reservations = await tx.inferenceJob.findMany({
          where: { OR: [{ status: { in: [...running] } }, { held: true }] },
          select: { nodeId: true, held: true, reservedMiB: true, decision: true, modelName: true, assignedDigest: true },
        })
        const managedNodeIds = snapshots.filter(({ node }) => inferenceConfiguration(node).residency.mode === 'BOUNDED_TTL')
          .map(({ node }) => node.id)
        const finished = managedNodeIds.length ? await tx.$queryRaw<Array<{ nodeId: string; finishedAt: Date }>>`
          SELECT node.id AS "nodeId", last_job."finishedAt" FROM "ComputeNode" node
          CROSS JOIN LATERAL (
            SELECT "finishedAt" FROM "InferenceJob"
            WHERE "nodeId" = node.id AND "finishedAt" IS NOT NULL
            ORDER BY "finishedAt" DESC LIMIT 1
          ) last_job
          WHERE node.id IN (${Prisma.join(managedNodeIds.map((id) => Prisma.sql`${id}::uuid`))})
        ` : []
        const completed = new Map(finished.map((job) => [job.nodeId, job.finishedAt.getTime()]))
        const recorded = await tx.inferenceModelSwitch.findMany({ include: {
          node: true, job: { select: { events: true } },
        } })
        const switches: typeof recorded = []
        for (const planned of recorded) {
          const residency = inferenceConfiguration(planned.node).residency
          const changed = planned.nodeVersion.getTime() !== planned.node.updatedAt.getTime()
          const idleSince = Math.max(planned.requestedAt.getTime(), completed.get(planned.nodeId) ?? 0)
          const timedOut = residency.mode === 'BOUNDED_TTL' && !reservations.some((r) => r.nodeId === planned.nodeId && !r.held) &&
            now.getTime() >= idleSince + (residency.keepAliveSeconds + 8) * 1000
          if (!changed && !timedOut && residency.mode === 'BOUNDED_TTL') {
            switches.push(planned)
            continue
          }
          if (timedOut && !changed) {
            await tx.inferenceJob.update({ where: { id: planned.jobId },
              data: transition(planned.job, 'WAITING_RESOURCES', 'MODEL_RELEASE_UNCONFIRMED', now) })
          }
          await tx.inferenceModelSwitch.delete({ where: { nodeId: planned.nodeId } })
        }
        for (const item of jobs) {
          const row = await tx.inferenceJob.findUniqueOrThrow({ where: { id: item.id } })
          const input = parseScheduledInference(row.request)
          const routing = routeJob(input, snapshots, reservations, {
            now: now.getTime(), jobId: row.id, createdAt: row.createdAt.getTime(), switches, completed,
            releaseUnconfirmed: timeline(row).some((event) => event.reason === 'MODEL_RELEASE_UNCONFIRMED'),
          })
          if (routing.selected) {
            const { node, model, reserve, loaded, released, keepAliveSeconds, timeoutMs } = routing.selected
            if (await configurationCurrent(tx, node)) {
              await tx.inferenceModelSwitch.deleteMany({ where: { jobId: row.id } })
              const phases = keepAliveSeconds === undefined ? [] : [
                ...(released ? ['MODEL_RELEASE_CONFIRMED'] : []), routing.reason,
                loaded ? 'MODEL_READY' : 'MODEL_LOAD_PENDING',
              ]
              const job = await tx.inferenceJob.update({ where: { id: row.id }, data: {
                ...transition(row, 'RUNNING', null, now, phases),
                decision: routing.reason, nodeId: node.id, nodeName: node.name, assignedDigest: model.digest,
                worker, leaseUntil: new Date(now.getTime() + leaseMs), startedAt: now, reservedMiB: reserve,
              } })
              return { job, input, url: node.inferenceUrl!, keepAliveSeconds, timeoutMs }
            }
          }
          let reason = routing.selected ? 'NODE_CONFIG_CHANGED' : routing.reason
          if (routing.release) {
            await tx.inferenceModelSwitch.update({ where: { nodeId: routing.release.nodeId },
              data: { releaseObservedAt: routing.release.at } })
          }
          if (routing.switch && await configurationCurrent(tx, routing.switch.node)) {
            const { node, residentModels } = routing.switch
            const planned = await tx.inferenceModelSwitch.create({ data: {
              jobId: row.id, nodeId: node.id, nodeVersion: node.updatedAt, requestedAt: now, residentModels,
            }, include: { node: true, job: { select: { events: true } } } })
            switches.push(planned)
            reason = 'MODEL_SWITCH_REQUESTED'
          }
          const changed = row.status !== 'WAITING_RESOURCES' || row.reason !== reason
          await tx.inferenceJob.update({ where: { id: row.id }, data: {
            ...(changed ? transition(row, 'WAITING_RESOURCES', reason, now) : {}),
            nextCheckAt: new Date(now.getTime() + (reason.startsWith('MODEL_') ? 1000 : 2500)),
          } })
        }
        return null
      })
    },
    async expire() {
      await locked((tx) => recover(tx, new Date()))
    },
    async heartbeat(id: string, worker: string) {
      const now = new Date()
      const { count } = await db.inferenceJob.updateMany({
        where: { id, worker, status: 'RUNNING', leaseUntil: { gt: now } },
        data: { leaseUntil: new Date(now.getTime() + leaseMs) },
      })
      return count === 1
    },
    async progress(id: string, worker: string, text: string, firstOutputAt: Date) {
      const { count } = await db.inferenceJob.updateMany({
        where: { id, worker, status: 'RUNNING', leaseUntil: { gt: new Date() } },
        data: { firstOutputAt, text, revision: { increment: 1 } },
      })
      return count === 1
    },
    complete(id: string, worker: string, result: {
      status: 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'INTERRUPTED'; reason: string | null; held: boolean;
      usage?: ProviderUsage; text?: string | null; embeddings?: number[][] | null; toolCalls?: AgentToolCall[]; firstOutputAt?: Date;
    }) {
      return locked(async (tx) => {
        const row = await tx.inferenceJob.findUnique({ where: { id } })
        const now = new Date()
        if (!row || row.worker !== worker || !row.leaseUntil || row.leaseUntil <= now || terminal(row.status)) return
        const cancelled = row.status === 'CANCEL_REQUESTED'
        await tx.inferenceJob.update({ where: { id }, data: {
          ...finalFields(row, cancelled ? 'CANCELLED' : result.status, cancelled ? row.reason : result.reason, now, result.held),
          request: await retainedRequest(tx, row), text: result.text ?? row.text, firstOutputAt: result.firstOutputAt ?? row.firstOutputAt,
          embeddings: !cancelled && result.embeddings ? json(result.embeddings) : undefined,
          toolCalls: !cancelled && result.toolCalls ? json(result.toolCalls) : undefined,
          usage: result.usage ? json(result.usage) : undefined,
        } })
      })
    },
    cancel(id: string, userId: string, admin: boolean) {
      return locked(async (tx) => {
        const row = await tx.inferenceJob.findUnique({ where: { id } })
        if (!row || (!admin && row.ownerId !== userId)) return null
        return cancel(tx, row, 'CANCELLED_BY_USER')
      })
    },
    erase(id: string, userId: string) {
      return locked(async (tx) => {
        const { count } = await tx.inferenceJob.updateMany({
          where: { id, ownerId: userId, status: { notIn: [...queuedOrRunning] } },
          data: { request: Prisma.DbNull, embeddings: Prisma.DbNull, toolCalls: Prisma.DbNull, text: null, payloadUntil: null, revision: { increment: 1 } },
        })
        if (count) {
          await tx.resultArtifact.deleteMany({ where: { turn: { jobId: id, conversation: { ownerId: userId } } } })
          await tx.voiceTurn.deleteMany({ where: { turn: { jobId: id, conversation: { ownerId: userId } } } })
        }
        return count === 1
      })
    },
    reconcile(nodeId: string) {
      return locked(async (tx) => {
        const active = await tx.inferenceJob.count({ where: { nodeId, status: { in: [...running] } } })
        if (active) throw new ApiError(409, 'INFERENCE_ACTIVE', 'A job on the node is active.')
        return tx.inferenceJob.updateMany({
          where: { nodeId, held: true }, data: { held: false, reservedMiB: null, revision: { increment: 1 } },
        })
      })
    },
  }
}

export type InferenceRow = Row
export type JobStore = ReturnType<typeof createJobStore>
