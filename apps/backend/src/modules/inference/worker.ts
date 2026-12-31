import type { MultimodalExecutor } from './multimodal.js'
import type { RenderExecutor } from './render.js'
import { randomUUID } from 'node:crypto'
import { RemoteFailure, failureState } from '../../adapters/compute/transport.js'
import type { InferenceProvider } from '../../adapters/compute/inference.js'
import { log } from '../../logging.js'
import type { ComputeModule } from '../compute/index.js'
import { snapshots } from './routing.js'
import type { JobStore } from './store.js'
import type { InferenceConfig } from './validation.js'

export function createWorker(store: JobStore, compute: ComputeModule, provider: InferenceProvider, config: InferenceConfig, render?: RenderExecutor, multimodal?: MultimodalExecutor, serviceLease?: (jobId: string) => Promise<void>) {
  const identity = randomUUID()
  const active = new Map<string, { controller: AbortController; work: Promise<void> }>()
  let timer: NodeJS.Timeout | undefined
  let tick: Promise<void> | undefined
  let stopping = false
  let nextPoll = 0

  async function execute(claim: NonNullable<Awaited<ReturnType<JobStore['claim']>>>, controller: AbortController) {
    const { job, input, url, keepAliveSeconds, timeoutMs } = claim
    const deadline = job.runUntil && AbortSignal.timeout(Math.max(0, job.runUntil.getTime() - Date.now()))
    const signal = deadline ? AbortSignal.any([controller.signal, deadline]) : controller.signal
    let text = ''
    let firstOutputAt: Date | undefined
    let lastSaved = 0
    let dispatched = false
    let heartbeat: Promise<void> | undefined
    const heartbeatTimer = setInterval(() => {
      if (heartbeat || controller.signal.aborted) return
      heartbeat = store.heartbeat(job.id, identity).then((alive) => {
        if (!alive) controller.abort()
      }).catch(() => controller.abort()).finally(() => { heartbeat = undefined })
    }, 1000)

    try {
      if (input.kind === 'RENDER') {
        if (!render) throw new RemoteFailure('blocked')
        const result = await render(input, job, signal, value => { dispatched = value })
        await store.complete(job.id, identity, { status: 'SUCCEEDED', reason: null, held: false, ...result })
        return
      }
      if (input.kind === 'MULTIMODAL_EMBED') {
        if (!multimodal) throw new RemoteFailure('blocked')
        await serviceLease?.(job.id)
        const result = await multimodal(input, job, signal, value => { dispatched = value })
        await serviceLease?.(job.id)
        await store.complete(job.id, identity, { status: 'SUCCEEDED', reason: null, held: false, ...result })
        return
      }
      if (!provider.capabilities.includes(input.kind)) throw new RemoteFailure('blocked')
      if (keepAliveSeconds !== undefined && provider.residency !== 'BOUNDED_TTL') {
        await store.complete(job.id, identity, { status: 'FAILED', reason: 'RESIDENCY_UNSUPPORTED', held: false })
        return
      }
      if (job.runUntil && job.runUntil.getTime() <= Date.now()) {
        await store.complete(job.id, identity, { status: 'FAILED', reason: 'AGENT_CALLBACK_TIMEOUT', held: false })
        return
      }
      if (input.kind === 'VISION') await serviceLease?.(job.id)
      const result = await provider.execute(url, job.modelName, input, signal, {
        dispatched: () => { dispatched = true },
        async delta(content) {
          text += content
          firstOutputAt ??= new Date()
          const now = Date.now()
          if (now - lastSaved >= 175) {
            lastSaved = now
            if (!await store.progress(job.id, identity, text, firstOutputAt)) controller.abort()
          }
          signal.throwIfAborted()
        },
      }, { keepAliveSeconds, timeoutMs, ownerId: job.ownerId, jobId: job.id })
      if (input.kind === 'VISION' && serviceLease) {
        try {
          await serviceLease(job.id)
        } catch {
          await store.complete(job.id, identity, { status: 'FAILED', reason: 'APP_POLICY_DENIED', held: false })
          return
        }
      }
      const empty = input.kind === 'CHAT' && !result.text?.trim() && !result.toolCalls?.length
      const callbackExpired = Boolean(job.runUntil && job.runUntil.getTime() <= Date.now())
      await store.complete(job.id, identity, {
        status: empty || callbackExpired ? 'FAILED' : 'SUCCEEDED',
        reason: callbackExpired ? 'AGENT_CALLBACK_TIMEOUT' : empty ? 'EMPTY_RESPONSE' : null,
        held: false, text: result.text, embeddings: result.embeddings, toolCalls: result.toolCalls,
        usage: result.usage, firstOutputAt,
      })
    } catch (error) {
      const state = failureState(error)
      const interrupted = controller.signal.aborted
      const timeoutPhase = error instanceof RemoteFailure && error.phase
      // Ein abgebrochener HTTP-Stream belegt keine Beendigung des Provider-Jobs.
      await store.complete(job.id, identity, {
        status: interrupted ? 'INTERRUPTED' : 'FAILED',
        reason: interrupted ? 'WORKER_INTERRUPTED' : deadline?.aborted ? 'AGENT_CALLBACK_TIMEOUT' :
          timeoutPhase ? `PROVIDER_${timeoutPhase.toUpperCase()}_TIMEOUT` : `PROVIDER_${state.toUpperCase()}`,
        held: dispatched && state !== 'unauthorized', text: text || undefined, firstOutputAt,
      }).catch(() => log('error', 'inference_completion_failed'))
    } finally {
      clearInterval(heartbeatTimer)
      await heartbeat
    }
  }

  function pump() {
    if (stopping || tick || Date.now() < nextPoll || active.size >= config.INFERENCE_WORKER_SLOTS) return
    tick = (async () => {
      const current = await snapshots(compute, true)
      while (!stopping && active.size < config.INFERENCE_WORKER_SLOTS) {
        const claim = await store.claim(identity, current)
        if (!claim) return
        const controller = new AbortController()
        if (stopping) {
          await store.complete(claim.job.id, identity, { status: 'INTERRUPTED', reason: 'WORKER_INTERRUPTED', held: false })
          return
        }
        const work = execute(claim, controller).finally(() => { active.delete(claim.job.id) })
        active.set(claim.job.id, { controller, work })
      }
    })().catch(() => {
      nextPoll = Date.now() + 5000
      log('error', 'inference_queue_unavailable')
    }).finally(() => { tick = undefined })
  }

  return {
    start() {
      if (timer || stopping) return
      timer = setInterval(pump, 1000)
      pump()
    },
    async stop() {
      stopping = true
      clearInterval(timer)
      for (const { controller } of active.values()) controller.abort()
      await tick
      await Promise.all([...active.values()].map(({ work }) => work))
    },
  }
}
