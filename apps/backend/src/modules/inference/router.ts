import { multimodalDeployment, permitsMultimodal } from './multimodal.js'
import { permitsRender, renderDeployment, renderModel } from './render.js'
import express from 'express'
import { setTimeout as wait } from 'node:timers/promises'
import { z } from 'zod'
import type { InferenceOption, InferenceRequest, JobResult } from '@ai-harness/shared'
import type { Database } from '../../db/client.js'
import { ApiError } from '../../http/errors.js'
import type { createAuth } from '../auth/router.js'
import type { ComputeModule } from '../compute/index.js'
import { inferenceConfiguration } from '../compute/registry.js'
import { nodeBlockReason, policyFor, snapshots } from './routing.js'
import { createJobStore, queued, running, terminal, type InferenceRow } from './store.js'
import { maxOutput, parseInferenceRequest, readInferenceConfig } from './validation.js'
import { metadata, nodeStatuses, view } from './views.js'

const jobId = z.uuid()
const filters = z.object({
  status: z.enum(['QUEUED', 'WAITING_RESOURCES', 'RUNNING', 'CANCEL_REQUESTED',
    'SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED']).optional(),
  node: z.uuid().optional(),
  model: z.string().trim().min(1).max(100).optional(),
})

function absent() {
  return new ApiError(404, 'INFERENCE_JOB_NOT_FOUND', 'Inference job not found.')
}

export function createInferenceRouter(
  db: Database, compute: ComputeModule, auth: ReturnType<typeof createAuth>, stopping: () => boolean, appOrigin: string,
) {
  const router = express.Router()
  const store = createJobStore(db, readInferenceConfig())
  const json = express.json({ limit: '112kb' })
  const streamCounts = new Map<string, number>()
  let recoveryAt = 0

  async function recoverPeriodically() {
    if (recoveryAt > Date.now()) return
    recoveryAt = Date.now() + 5000
    await store.expire()
  }

  function id(value: unknown) {
    const parsed = jobId.safeParse(value)
    if (!parsed.success) throw absent()
    return parsed.data
  }

  function key(value: unknown) {
    const parsed = jobId.safeParse(value)
    if (!parsed.success) throw new ApiError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'A UUID Idempotency-Key is required.')
    return parsed.data
  }

  function result(row: InferenceRow & { agentStep?: { runId: string } | null }, owner: string, technical: boolean): JobResult {
    const retained = !terminal(row.status) || Boolean(row.payloadUntil && row.payloadUntil > new Date())
    return {
      job: view(row, owner, technical), revision: row.revision, text: retained ? row.text : null,
      embeddings: retained ? row.embeddings as number[][] | null : null,
    }
  }

  async function validateSelection(input: InferenceRequest) {
    const node = await compute.registry.find(input.model.nodeId)
    if (input.kind === 'MULTIMODAL_EMBED') {
      if (!node?.enabled || !node.inferenceEnabled || node.inferenceDrain || !permitsMultimodal(input, await multimodalDeployment(compute))) {
        throw new ApiError(422, 'MODEL_NOT_ELIGIBLE', 'No matching shared image/text embedding space is available.')
      }
      return
    }
    if (input.kind === 'RENDER') {
      if (!node?.enabled || !node.inferenceEnabled || node.inferenceDrain || !permitsRender(input, await renderDeployment(compute))) {
        throw new ApiError(422, 'RENDER_UNAVAILABLE', 'No matching verified render workflow is available.')
      }
      return
    }
    const policy = node && inferenceConfiguration(node).models.find((entry) => entry.name === input.model.name &&
      (!entry.digest || entry.digest === input.model.digest))
    if (!policy || !policy.kinds.includes(input.kind) || input.contextTokens > policy.maxContext ||
      (input.kind === 'VISION' && (policy.vision !== input.contract || input.outputTokens > maxOutput(policy))) ||
        (input.kind === 'CHAT' && ((input.thinking && !policy.thinking) || input.outputTokens > maxOutput(policy)))) {
      throw new ApiError(422, 'MODEL_NOT_ELIGIBLE', 'The model does not permit the selected parameters.')
    }
  }

  async function owned(job: string, ownerId: string) {
    const query = { where: { id: job, ownerId, appArtifactGrant: null }, include: { agentStep: { select: { runId: true } } } }
    let row = await db.inferenceJob.findFirst(query)
    if (row && !terminal(row.status) &&
      (row.leaseUntil ?? row.waitingUntil).getTime() <= Date.now()) {
      await store.expire()
      row = await db.inferenceJob.findFirst(query)
    }
    if (!row) throw absent()
    return row
  }

  router.use((req, _res, next) => {
    const origin = req.get('Origin')
    if ((origin && origin !== appOrigin) || req.get('Sec-Fetch-Site') === 'cross-site') {
      next(new ApiError(403, 'ORIGIN_FORBIDDEN', 'Request origin is not allowed.'))
      return
    }
    next()
  }, auth.requireSession, (_req, _res, next) => {
    // Ein laufender Entwickler-Container kann beim Hot Reload noch den M1-Client geladen haben.
    if (!db.inferenceJob) {
      next(new ApiError(503, 'DATABASE_UNAVAILABLE', 'The inference database is unavailable.'))
      return
    }
    next()
  })
  router.get('/options', auth.requireRole('ADMIN'), async (_req, res) => {
    const options: InferenceOption[] = []
    for (const snapshot of await snapshots(compute)) {
      const inventory = snapshot.inventory.models.filter((model) => model.installed !== false)
      const seen = new Set<string>()
      for (const model of inventory) {
        seen.add(model.name)
        const policy = policyFor(snapshot, model) ?? null
        const reason = nodeBlockReason(snapshot) ?? (policy ? null : 'MODEL_NOT_ELIGIBLE')
        options.push({
          model: { name: model.name, digest: model.digest, nodeId: snapshot.node.id },
          nodeName: snapshot.node.name, policy: policy && { ...policy, maxContext: Math.min(policy.maxContext, 32768) },
          available: reason === null, reason,
        })
      }
      for (const policy of inferenceConfiguration(snapshot.node).models.filter((entry) => !seen.has(entry.name))) {
        options.push({
          model: { name: policy.name, digest: policy.digest ?? null, nodeId: snapshot.node.id },
          nodeName: snapshot.node.name, policy, available: false,
          reason: nodeBlockReason(snapshot) ?? 'MODEL_NOT_ELIGIBLE',
        })
      }
    }
    res.json(options)
  })
  router.get('/overview', auth.requireRole('ADMIN'), async (_req, res) => {
    await recoverPeriodically()
    const user = res.locals.user!
    const where = user.role === 'ADMIN' ? {} : { ownerId: user.id }
    const [nodes, counts] = await Promise.all([
      snapshots(compute).then((values) => nodeStatuses(db, values)),
      db.inferenceJob.groupBy({ by: ['status'], where, _count: { _all: true } }),
    ])
    const total = (statuses: readonly string[]) => counts.reduce((count, item) =>
      count + (statuses.includes(item.status) ? item._count._all : 0), 0)
    res.json({
      nodes, running: total(running), waiting: total(queued),
      finished: total(['SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED']),
      errors: total(['FAILED', 'INTERRUPTED']),
    })
  })
  router.post('/nodes/:id/reconcile', auth.requireRole('ADMIN'), json, async (req, res) => {
    if (!z.strictObject({ confirmedIdle: z.literal(true) }).safeParse(req.body).success) {
      throw new ApiError(400, 'IDLE_CONFIRMATION_REQUIRED', 'The operator must confirm that the provider is idle.')
    }
    const target = id(req.params.id)
    const node = await compute.registry.find(target)
    if (!node) throw absent()
    const { gpuState, gpus } = compute.monitor.nodeStatus(node)
    if (!node.inferenceDrain || gpuState !== 'available' ||
      gpus.some((gpu) => gpu.utilizationPercent === null || gpu.utilizationPercent > 10)) {
      throw new ApiError(409, 'RECONCILIATION_BLOCKED', 'Drain the node and confirm fresh idle telemetry before reconciliation.')
    }
    await store.reconcile(target)
    res.sendStatus(204)
  })

  router.get('/render/options', async (_req, res) => {
    const deployment = await renderDeployment(compute)
    const node = deployment && await compute.registry.find(deployment.nodeId)
    res.json(deployment && node?.enabled && node.inferenceEnabled && !node.inferenceDrain ?
      [{ nodeId: deployment.nodeId, name: renderModel, digest: deployment.digest }] : [])
  })

  router.get('/jobs', async (req, res) => {
    await recoverPeriodically()
    const query = filters.safeParse(req.query)
    if (!query.success) throw new ApiError(400, 'INVALID_INFERENCE_FILTER', 'Invalid job filter.')
    const { status, model, node } = query.data
    const user = res.locals.user!
    const rows = await db.inferenceJob.findMany({
      where: {
        ownerId: user.role === 'ADMIN' ? undefined : user.id, status, appArtifactGrant: null,
        OR: node ? [{ nodeId: node }, { requestedNodeId: node }] : undefined,
        modelName: model ? { contains: model, mode: 'insensitive' } : undefined,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: 100, select: metadata,
    })
    res.json(rows.map((row) => view(row, user.id, user.role === 'ADMIN')))
  })
  router.post('/jobs', json, async (req, res) => {
    const owner = res.locals.user!.id
    const requestKey = key(req.get('Idempotency-Key'))
    const input = parseInferenceRequest(req.body)
    const exists = await db.inferenceJob.findUnique({
      where: { ownerId_idempotencyKey: { ownerId: owner, idempotencyKey: requestKey } }, select: { id: true },
    })
    if (!exists) await validateSelection(input)
    const row = await store.enqueue(owner, requestKey, input)
    res.location(`/api/inference/jobs/${row.id}`).status(202).json(view(row, owner, res.locals.user!.role === 'ADMIN'))
  })
  router.get('/jobs/:id', async (req, res) => {
    const user = res.locals.user!
    const row = await db.inferenceJob.findFirst({
      where: { id: id(req.params.id), ownerId: user.role === 'ADMIN' ? undefined : user.id, appArtifactGrant: null }, select: metadata,
    })
    if (!row) throw absent()
    res.json(view(row, user.id, user.role === 'ADMIN'))
  })
  router.get('/jobs/:id/result', async (req, res) => {
    const owner = res.locals.user!.id
    res.json(result(await owned(id(req.params.id), owner), owner, res.locals.user!.role === 'ADMIN'))
  })
  router.delete('/jobs/:id/result', async (req, res) => {
    const owner = res.locals.user!.id
    const job = await owned(id(req.params.id), owner)
    if (!await store.erase(job.id, owner)) throw new ApiError(409, 'INFERENCE_ACTIVE', 'Finish or cancel the job first.')
    res.sendStatus(204)
  })
  router.post('/jobs/:id/cancel', async (req, res) => {
    const user = res.locals.user!
    const row = await store.cancel(id(req.params.id), user.id, user.role === 'ADMIN')
    if (!row) throw absent()
    res.json(view(row, user.id, user.role === 'ADMIN'))
  })
  router.post('/jobs/:id/retry', async (req, res) => {
    const owner = res.locals.user!.id
    const job = await owned(id(req.params.id), owner)
    if (job.held || !terminal(job.status) || !job.request || !job.payloadUntil || job.payloadUntil <= new Date() ||
        (typeof job.request === 'object' && 'agent' in job.request)) {
      throw new ApiError(409, 'INFERENCE_RETRY_UNAVAILABLE', 'The original request is unavailable for retry.')
    }
    const input = parseInferenceRequest(job.request)
    await validateSelection(input)
    const created = await store.enqueue(owner, key(req.get('Idempotency-Key')), input, job.id)
    res.location(`/api/inference/jobs/${created.id}`).status(202).json(view(created, owner, res.locals.user!.role === 'ADMIN'))
  })

  router.get('/jobs/:id/events', async (req, res) => {
    const owner = res.locals.user!.id
    const job = id(req.params.id)
    let row = await owned(job, owner)
    const active = streamCounts.get(owner) ?? 0
    if (active >= 3 || streamCounts.size >= 96) {
      throw new ApiError(429, 'INFERENCE_STREAM_LIMIT', 'Too many open inference streams.')
    }
    streamCounts.set(owner, active + 1)
    const controller = new AbortController()
    res.on('close', () => controller.abort())
    res.set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' })
    res.flushHeaders()
    let last = req.get('Last-Event-ID')
    const until = Date.now() + 60_000
    let ping = Date.now()
    try {
      while (!controller.signal.aborted && !stopping() && Date.now() < until) {
        const session = await auth.resolveSession(req)
        if (session?.id !== owner || session.role !== res.locals.user!.role || controller.signal.aborted) break
        const revision = String(row.revision)
        if (revision !== last) {
          const event = terminal(row.status) ? (row.status === 'SUCCEEDED' ? 'final' : 'failed') :
            row.text ? 'delta' : 'status'
          // Ein Snapshot ersetzt den sichtbaren Text. Reconnects können keine Tokens doppelt anhängen.
          if (!res.write(`id: ${revision}\nevent: ${event}\ndata: ${JSON.stringify(result(row, owner, res.locals.user!.role === 'ADMIN'))}\n\n`)) break
          last = revision
          ping = Date.now()
        } else if (Date.now() - ping >= 10_000) {
          if (!res.write(': keepalive\n\n')) break
          ping = Date.now()
        }
        if (terminal(row.status)) break
        await wait(650, undefined, { signal: controller.signal })
        row = await owned(job, owner)
      }
    } catch {
      // Ein getrenntes Streaming-Frontend verändert den Jobzustand nicht.
    } finally {
      const remaining = (streamCounts.get(owner) ?? 1) - 1
      if (remaining > 0) streamCounts.set(owner, remaining)
      else streamCounts.delete(owner)
      res.end()
    }
  })
  return router
}
