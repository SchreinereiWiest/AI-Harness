import type { ChatMessage, ChatTurn, ConversationSummary, InferenceRequest, Page } from '@ai-harness/shared'
import { Prisma, type Conversation } from '../../../generated/prisma/client.js'
import type { Database } from '../../db/client.js'
import { ApiError } from '../../http/errors.js'
import { active as agentActive, createAgentStore, fingerprint, type Tx } from '../agents/store.js'
import type { AgentConfig } from '../agents/config.js'
import type { ComputeModule } from '../compute/index.js'
import { policyFor, snapshots } from '../inference/routing.js'
import { createJobStore, terminal } from '../inference/store.js'
import { parseInferenceRequest, type InferenceConfig } from '../inference/validation.js'

const turnData = {
  job: { select: { id: true, ownerId: true, request: true, text: true, revision: true, status: true, reason: true, usage: true,
    payloadUntil: true } },
  run: { select: { id: true, input: true, output: true, revision: true, status: true, reason: true, payloadUntil: true,
    session: { select: { ownerId: true } } } },
} satisfies Prisma.ConversationTurnInclude

type Turn = Prisma.ConversationTurnGetPayload<{ include: typeof turnData }>
export type Submission = { text: string } | { action: 'retry' | 'regenerate'; turnId: string }
const missing = () => new ApiError(404, 'CONVERSATION_NOT_FOUND', 'Conversation or turn not found.')
const conflict = (code: string) => new ApiError(409, code, 'The conversation changed or is busy.')
const pageSize = 12

export function summary(value: Conversation): ConversationSummary {
  return { id: value.id, title: value.title, mode: value.mode, archivedAt: value.archivedAt?.toISOString() ?? null,
    updatedAt: value.updatedAt.toISOString() }
}

function directInput(value: Prisma.JsonValue | null) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.messages)) return null
  const message = value.messages.at(-1)
  return message && typeof message === 'object' && !Array.isArray(message) && message.role === 'user' &&
    typeof message.content === 'string' ? message.content : null
}

function backedBy(row: Turn, owner: string) {
  if (row.job?.ownerId === owner) return { type: 'job' as const, row: row.job, active: !terminal(row.job.status) }
  if (row.run?.session.ownerId === owner) return { type: 'run' as const, row: row.run, active: agentActive.includes(row.run.status) }
  throw missing()
}

export function turnView(row: Turn, owner: string): ChatTurn {
  const task = backedBy(row, owner)
  const retained = task.active || Boolean(task.row.payloadUntil && task.row.payloadUntil > new Date())
  const job = task.type === 'job' ? task.row : null
  const usage = job?.usage
  return { id: row.id, sequence: row.sequence, revision: task.row.revision, createdAt: row.createdAt.toISOString(), originId: row.originId,
    prompt: !retained ? null : task.type === 'job' ? directInput(task.row.request) : task.row.input,
    answer: !retained ? null : task.type === 'job' ? task.row.text : task.row.output,
    task: { id: task.row.id, type: task.type }, status: task.row.status, reason: task.row.reason,
    finishReason: retained && usage && typeof usage === 'object' && !Array.isArray(usage) && usage.finishReason === 'length' ? 'length' : null,
  }
}

export function turnIsActive(value: ChatTurn) {
  return value.task.type === 'job' ? !terminal(value.status as Parameters<typeof terminal>[0]) :
    agentActive.includes(value.status as Parameters<typeof agentActive.includes>[0])
}

export async function directChoices(compute: ComputeModule) {
  return (await snapshots(compute)).flatMap((snapshot) => snapshot.inventory.models.flatMap((model) => {
    const policy = policyFor(snapshot, model)
    if (!snapshot.node.enabled || !snapshot.node.inferenceEnabled || !snapshot.inferenceAllowed || !snapshot.node.inferenceUrl || model.installed === false || !policy?.kinds.includes('CHAT')) return []
    return [{ model: { name: model.name, digest: model.digest, nodeId: snapshot.node.id }, context: Math.min(policy.maxContext, 32768) }]
  })).sort((a, b) => b.context - a.context || a.model.name.localeCompare(b.model.name) || a.model.nodeId.localeCompare(b.model.nodeId))
}

export function conversations(db: Database, compute: ComputeModule, config: AgentConfig | null, settings: InferenceConfig) {
  const jobs = createJobStore(db, settings)
  const agents = createAgentStore(db, config, settings.INFERENCE_RETENTION_HOURS)

  async function owned(id: string, owner: string, tx: Tx | Database = db) {
    const value = await tx.conversation.findFirst({ where: { id, ownerId: owner } })
    if (!value) throw missing()
    return value
  }

  function write<T>(id: string, owner: string, work: (tx: Tx, chat: Conversation) => Promise<T>) {
    return db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Conversation" WHERE id = ${id}::uuid AND "ownerId" = ${owner}::uuid FOR UPDATE`
      return work(tx, await owned(id, owner, tx))
    })
  }

  async function recent(id: string, owner: string, before?: number): Promise<Page<ChatTurn>> {
    await owned(id, owner)
    const rows = await db.conversationTurn.findMany({ where: { conversationId: id, sequence: before ? { lt: before } : undefined },
      include: turnData, orderBy: { sequence: 'desc' }, take: pageSize + 1 })
    const items = rows.slice(0, pageSize)
    return { items: items.map((row) => turnView(row, owner)).reverse(),
      nextCursor: rows.length > pageSize ? String(items.at(-1)!.sequence) : null }
  }

  function latest(tx: Tx | Database, id: string) {
    return tx.conversationTurn.findFirst({ where: { conversationId: id }, orderBy: { sequence: 'desc' }, include: turnData })
  }

  return {
    async capabilities() {
      const [models, agent] = await Promise.all([directChoices(compute), agents.definition()])
      return [
        { mode: 'DIRECT', label: 'Schnell', available: models.length > 0 },
        { mode: 'AGENT', label: 'Agent', available: Boolean(agent?.enabled && agent.state === 'reachable' && agent.healthSignature === config?.signature) },
      ]
    },
    owned, recent,
    async newest(id: string, owner: string) {
      await owned(id, owner)
      const row = await latest(db, id)
      return row ? turnView(row, owner) : null
    },
    async create(id: string, ownerId: string, mode: Conversation['mode'], forkedFromId?: string) {
      if (forkedFromId) await owned(forkedFromId, ownerId)
      const row = await db.conversation.upsert({ where: { id }, update: {},
        create: { id, mode, ownerId, forkedFromId, title: 'Neuer Chat' } })
      if (row.ownerId !== ownerId || row.mode !== mode || row.forkedFromId !== (forkedFromId ?? null)) throw missing()
      return summary(row)
    },
    update(id: string, owner: string, input: { title?: string; archived?: boolean }) {
      return write(id, owner, async (tx) => summary(await tx.conversation.update({ where: { id }, data: {
        title: input.title, archivedAt: input.archived === undefined ? undefined : input.archived ? new Date() : null,
      } })))
    },
    submit(id: string, owner: string, key: string, input: Submission) {
      return write(id, owner, async (tx, chat) => {
        const hash = fingerprint(input)
        const previous = await tx.conversationTurn.findUnique({ where: { conversationId_requestKey: { conversationId: id, requestKey: key } }, include: turnData })
        if (previous) {
          if (previous.fingerprint !== hash) throw conflict('IDEMPOTENCY_CONFLICT')
          return turnView(previous, owner)
        }
        if (chat.archivedAt) throw conflict('CHAT_ARCHIVED')
        const last = await latest(tx, id)
        if (last && backedBy(last, owner).active) throw conflict('CHAT_BUSY')
        const replacement = 'action' in input
        const prior = last && turnView(last, owner)
        if (replacement && (!prior || prior.id !== input.turnId || !prior.prompt ||
            (input.action === 'retry' ? !['FAILED', 'CANCELLED'].includes(prior.status) : prior.status !== 'SUCCEEDED'))) {
          throw conflict('CHAT_ACTION_UNAVAILABLE')
        }
        const text = replacement ? prior!.prompt! : input.text
        const originId = replacement ? prior!.originId ?? prior!.id : undefined
        const origin = originId && (originId === last?.id ? last : await tx.conversationTurn.findFirst({
          where: { id: originId, conversationId: id }, select: { sequence: true },
        }))
        const history = (await tx.conversationTurn.findMany({ where: { conversationId: id,
          sequence: origin ? { lt: origin.sequence } : undefined }, orderBy: { sequence: 'desc' }, take: 48, include: turnData }))
          .map((row) => turnView(row, owner))
        const seen = new Set<string>()
        const context = history.filter((row) => {
          const group = row.originId ?? row.id
          if (seen.has(group)) return false
          seen.add(group)
          return row.status === 'SUCCEEDED' && row.prompt && row.answer
        })
        const executionKey = crypto.randomUUID()
        let link: { jobId: string } | { runId: string }
        let agentSessionId: string | undefined
        if (chat.mode === 'AGENT') {
          if (text.length > 2048 || Buffer.byteLength(text) > 4096) throw new ApiError(400, 'CHAT_MESSAGE_TOO_LONG', 'Agent message is too long.')
          const row = await agents.enqueueIn(tx, owner, executionKey, { text, sessionId: chat.agentSessionId ?? undefined,
            context: context.slice(0, 2).reverse().map(({ prompt, answer }) => ({ user: prompt, assistant: answer })) })
          link = { runId: row.id }
          agentSessionId = row.sessionId
          if (replacement) await tx.agentRun.update({ where: { id: row.id }, data: { retryOfId: prior!.task.id } })
        } else {
          const model = (await directChoices(compute))[0]
          if (!model) throw new ApiError(503, 'CHAT_MODEL_UNAVAILABLE', 'No model is eligible for chat.')
          const contextTokens = Math.min(4096, model.context)
          const outputTokens = Math.min(256, Math.floor(contextTokens / 4))
          const messages: ChatMessage[] = [{ role: 'user', content: text }]
          let limit = Math.min(16384, contextTokens - outputTokens) - Buffer.byteLength(text) - 24
          for (const { prompt, answer } of context.slice(0, 11)) {
            const size = Buffer.byteLength(prompt!) + Buffer.byteLength(answer!) + 48
            if (size > limit || answer!.length > 8192) break
            messages.unshift({ role: 'user', content: prompt! }, { role: 'assistant', content: answer! })
            limit -= size
          }
          const selection: InferenceRequest = { kind: 'CHAT', model: model.model, routing: 'AUTO',
            contextTokens, outputTokens, messages }
          const row = await jobs.enqueueIn(tx, owner, executionKey, parseInferenceRequest(selection), replacement ? prior!.task.id : undefined)
          link = { jobId: row.id }
        }
        const turn = await tx.conversationTurn.create({ data: { conversationId: id, requestKey: key, fingerprint: hash,
          sequence: (last?.sequence ?? 0) + 1, originId, ...link }, include: turnData })
        await tx.conversation.update({ where: { id }, data: { updatedAt: new Date(), agentSessionId } })
        return turnView(turn, owner)
      })
    },
    async cancel(id: string, owner: string, turnId: string) {
      await owned(id, owner)
      const row = await db.conversationTurn.findFirst({ where: { id: turnId, conversationId: id }, include: turnData })
      if (!row) throw missing()
      const task = backedBy(row, owner)
      if (task.type === 'job') await jobs.cancel(task.row.id, owner, false)
      else await agents.cancel(task.row.id, owner, false)
    },
    erase(id: string, owner: string) {
      return write(id, owner, async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215902)`
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215901)`
        const ownJob: Prisma.InferenceJobWhereInput = { ownerId: owner, OR: [
          { conversationTurn: { conversationId: id } }, { agentStep: { run: { conversationTurn: { conversationId: id } } } },
        ] }
        const ownRun = { session: { ownerId: owner }, conversationTurn: { conversationId: id } }
        const [busyJobs, busyRuns] = await Promise.all([
          tx.inferenceJob.count({ where: { ...ownJob, status: { in: ['QUEUED', 'WAITING_RESOURCES', 'RUNNING', 'CANCEL_REQUESTED'] } } }),
          tx.agentRun.count({ where: { ...ownRun, status: { in: agentActive } } }),
        ])
        if (busyJobs || busyRuns) throw conflict('CHAT_BUSY')
        await tx.inferenceJob.updateMany({ where: ownJob, data: { request: Prisma.DbNull, text: null, embeddings: Prisma.DbNull,
          toolCalls: Prisma.DbNull, payloadUntil: null, revision: { increment: 1 } } })
        await tx.agentStep.updateMany({ where: { run: ownRun }, data: { arguments: Prisma.DbNull, result: Prisma.DbNull } })
        await tx.agentRun.updateMany({ where: ownRun, data: { input: null, output: null, payload: null, payloadUntil: null, revision: { increment: 1 } } })
        await tx.conversation.delete({ where: { id } })
      })
    },
  }
}
