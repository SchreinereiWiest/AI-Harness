import type { JobUsage, JobView, NodeInferenceStatus } from '@ai-harness/shared'
import type { Database } from '../../db/client.js'
import { nodeBlockReason, type Snapshot } from './routing.js'
import { queued, running, terminal, timeline, type InferenceRow } from './store.js'

export const metadata = {
  id: true, ownerId: true, kind: true, routing: true, interactive: true, status: true,
  reason: true, decision: true, requestedNodeId: true, modelName: true, modelDigest: true,
  nodeId: true, nodeName: true, assignedDigest: true, usage: true, events: true,
  createdAt: true, startedAt: true, firstOutputAt: true, finishedAt: true, payloadUntil: true,
  retryOfId: true, reservedMiB: true, held: true,
  agentStep: { select: { runId: true } },
} as const

function resourceWait(events: ReturnType<typeof timeline>, createdAt: number, queueEnd: number) {
  const first = events[0]
  if (!first || first.status !== 'QUEUED' || Date.parse(first.at) !== createdAt) return null
  return events.reduce((total, event, index) => {
    if (event.status !== 'WAITING_RESOURCES') return total
    const start = Date.parse(event.at)
    const next = index + 1 < events.length ? Date.parse(events[index + 1].at) : queueEnd
    return total + Math.max(0, Math.min(next, queueEnd) - start)
  }, 0)
}

export function view(row: Pick<InferenceRow, Exclude<keyof typeof metadata, 'agentStep'>> &
  { agentStep?: { runId: string } | null }, userId: string, technical = true): JobView {
  const provider = row.usage as Partial<JobUsage> | null
  const stop = row.finishedAt?.getTime() ?? Date.now()
  const started = row.startedAt?.getTime()
  const own = row.ownerId === userId
  const events = timeline(row)
  const queueEnd = started ?? stop
  const created = row.createdAt.getTime()
  const elapsed = (end: number, start: number) => end >= start ? end - start : null
  return {
    id: row.id, own, kind: row.kind, routing: row.routing, status: row.status,
    priority: row.interactive ? 'INTERACTIVE' : 'NORMAL',
    model: { nodeId: technical ? row.requestedNodeId : '', name: row.modelName, digest: technical ? row.modelDigest : null },
    assignedNodeId: technical ? row.nodeId : null, assignedNodeName: technical ? row.nodeName : null,
    assignedDigest: technical ? row.assignedDigest : null,
    reason: row.reason, decision: technical ? row.decision : null, createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null, finishedAt: row.finishedAt?.toISOString() ?? null,
    retryOfId: row.retryOfId, reservedMiB: technical ? row.reservedMiB : null, held: technical && row.held,
    agentRunId: row.agentStep?.runId,
    canRetry: own && !row.agentStep && terminal(row.status) && Boolean(row.payloadUntil && row.payloadUntil.getTime() > Date.now()),
    events,
    usage: {
      finishReason: provider?.finishReason === 'length' ? 'length' : undefined,
      queueMs: elapsed(queueEnd, created), resourceWaitMs: queueEnd >= created ? resourceWait(events, created, queueEnd) : null,
      runtimeMs: started === undefined ? null : elapsed(stop, started),
      ttftMs: started === undefined || !row.firstOutputAt ? null : elapsed(row.firstOutputAt.getTime(), started),
      providerMs: provider?.providerMs ?? null, loadMs: provider?.loadMs ?? null,
      promptTokens: provider?.promptTokens ?? null, outputTokens: provider?.outputTokens ?? null,
      promptPerSecond: provider?.promptPerSecond ?? null, outputPerSecond: provider?.outputPerSecond ?? null,
    },
  }
}

export async function nodeStatuses(db: Database, snapshots: Snapshot[]): Promise<NodeInferenceStatus[]> {
  const jobs = await db.inferenceJob.findMany({
    where: { OR: [{ status: { in: [...queued, ...running] } }, { held: true }] },
    select: { nodeId: true, requestedNodeId: true, status: true, reservedMiB: true, held: true },
  })
  const last = await db.inferenceJob.findMany({
    where: { nodeId: { not: null }, decision: { not: null } },
    orderBy: [{ startedAt: 'desc' }, { id: 'asc' }], distinct: ['nodeId'],
    select: { nodeId: true, decision: true },
  })
  const switches = await db.inferenceModelSwitch.findMany({
    where: { job: { status: { in: [...queued] }, waitingUntil: { gt: new Date() } } },
    select: { nodeId: true, nodeVersion: true },
  })
  return snapshots.map((snapshot) => {
    const { node, status } = snapshot
    const related = jobs.filter((job) => job.nodeId === node.id)
    const active = related.filter((job) => running.some((state) => state === job.status)).length
    const held = related.some((job) => job.held)
    const switching = switches.some((value) => value.nodeId === node.id && value.nodeVersion.getTime() === node.updatedAt.getTime())
    const reason = held ? 'NODE_HELD' : nodeBlockReason(snapshot) ??
      (switching ? 'MODEL_SWITCH_RESERVED' : active >= node.inferenceSlots ? 'CAPACITY_EXHAUSTED' : null)
    return {
      id: node.id, name: node.name, enabled: node.inferenceEnabled, drain: node.inferenceDrain,
      slots: node.inferenceSlots, running: active, held, reason, admissible: reason === null,
      waiting: jobs.filter((job) => job.requestedNodeId === node.id &&
        queued.some((state) => state === job.status)).length,
      reservedMiB: related.reduce((total, job) => total + (job.reservedMiB ?? 0), 0),
      lastDecision: last.find((job) => job.nodeId === node.id)?.decision ?? null, gpus: status.gpus,
    }
  })
}
