import type { agentPool, RuntimeIdentity } from './pool.js'
import { authorizeOperation } from '../integrations/policy.js'
import { isAppOperation } from '../integrations/catalog.js'
import { toolSchema, toolsForRun } from './tool-catalog.js'
import { randomUUID } from 'node:crypto'
import type { AgentStatus } from '@ai-harness/shared'
import { failureState } from '../../adapters/compute/transport.js'
import type { Hermes, HermesEvent } from '../../adapters/compute/hermes.js'
import type { Database } from '../../db/client.js'
import { log } from '../../logging.js'
import { runProfile } from '../assistant/profiles.js'
import { createJobStore, json, terminal } from '../inference/store.js'
import { delegation, signedOptions, type AgentConfig } from './config.js'
import { active, audit, createAgentStore, locked, runDetails, type Run, type Tx } from './store.js'

export async function handshake(runtime: Hermes, config: AgentConfig, signal: AbortSignal) {
  const { models, capabilities, toolsets } = await runtime.discover(signal)
  const bridge = capabilities.harness_bridge
  const allowed = new Set<string>(config.tools)
  return models.includes(config.runtimeModel) && bridge?.pin === config.pin &&
    (bridge.run_timeout_seconds === undefined || bridge.run_timeout_seconds * 1000 >= config.timeoutMs) &&
    config.output <= (bridge.max_output_tokens ?? 2048) && (!config.profilePrompts || bridge.profile_instructions === true) &&
    (!config.manifest || bridge.tool_manifest === (config.manifestKey ? 2 : 1)) &&
    bridge.effective_tools.length === allowed.size && new Set(bridge.effective_tools).size === allowed.size &&
    bridge.effective_tools.every((name) => allowed.has(name)) &&
    toolsets.filter((set) => set.enabled).every((set) => set.tools.length > 0 && set.tools.every((name) => allowed.has(name)))
}

export function createAgentWorker(db: Database, config: AgentConfig | null, legacy: Hermes | null,
  jobs: ReturnType<typeof createJobStore>, retentionHours: number, pool?: ReturnType<typeof agentPool>) {
  const store = createAgentStore(db, config, retentionHours)
  const controller = new AbortController()
  let timer: NodeJS.Timeout | undefined
  let pulse: Promise<void> | undefined
  let sweepAt = 0

  type Update = Parameters<Database['agentRun']['update']>[0]['data'] | null
  async function change(claim: Run, operation: (row: Run, tx: Tx) => Update | Promise<Update>) {
    return locked(db, async (tx) => {
      const row = await tx.agentRun.findFirst({ where: {
        id: claim.id, worker: claim.worker, leaseUntil: { gt: new Date() }, status: { in: active },
      }, include: runDetails })
      const data = row && await operation(row, tx)
      return data ? tx.agentRun.update({ where: { id: claim.id }, data, include: runDetails }) : row
    })
  }

  async function event(claim: Run, frame: HermesEvent) {
    await change(claim, (row) => {
      if (row.status === 'CANCEL_REQUESTED') return null
      if (frame.seq !== null && row.sequence !== null && frame.seq <= row.sequence) return null
      const gap = frame.seq === null || frame.seq > (row.sequence ?? 0) + 1
      const streamGap = gap || row.streamGap
      const text = streamGap ? '' : (row.output ?? '') + (frame.delta ?? '')
      return {
        sequence: frame.seq ?? row.sequence, cursor: frame.cursor ?? row.cursor, streamGap,
        output: Buffer.byteLength(text) <= 262144 ? text : null,
        revision: { increment: 1 },
        ...(gap && !row.streamGap ? { events: audit(row, 'EVENT_GAP') } : {}),
      }
    })
  }

  async function finish(claim: Run, status: AgentStatus, reason: string | null, output?: string, metadata?: object) {
    await change(claim, async (row, tx) => {
      if (status === 'SUCCEEDED' && row.status === 'CANCEL_REQUESTED') {
        await jobs.cancelAgentChildren(tx, row.session.ownerId, row.id, row.reason ?? 'CANCELLED_BY_USER')
        return { ...store.finish(row, 'INTERRUPTED', 'CANCEL_UNCONFIRMED'), output: null }
      }
      const modelSteps = row.steps.filter((step) => step.kind === 'MODEL')
      // Ein Runtime-Ergebnis allein ist kein Beleg für die Scheduler-Ausführung.
      if (status === 'SUCCEEDED' && (!modelSteps.length || modelSteps.some((step) => step.job?.status !== 'SUCCEEDED') ||
          row.steps.some((step) => step.kind === 'TOOL' && step.state === 'PENDING'))) {
        await jobs.cancelAgentChildren(tx, row.session.ownerId, row.id, 'AGENT_EXECUTION_UNVERIFIED')
        return { ...store.finish(row, 'FAILED', 'AGENT_EXECUTION_UNVERIFIED'), output: null }
      }
      if (status !== 'SUCCEEDED') await jobs.cancelAgentChildren(tx, row.session.ownerId, row.id, reason ?? 'AGENT_MODEL_CANCELLED')
      return { ...store.finish(row, status, reason), output: status === 'SUCCEEDED' ? output : null,
        ...(metadata ? { runtime: json(metadata) } : {}) }
    })
  }

  async function cancelChildren(row: Run) {
    await locked(db, (tx) => jobs.cancelAgentChildren(tx, row.session.ownerId, row.id, row.reason ?? 'AGENT_MODEL_CANCELLED'))
  }

  function runStatus(status: NonNullable<Awaited<ReturnType<Hermes['status']>>>) {
    return { provider: status.runtime?.provider ?? null, model: status.runtime?.model ?? null,
      inputTokens: status.usage?.input_tokens ?? null, outputTokens: status.usage?.output_tokens ?? null }
  }

  async function observe(claim: Run) {
    if (!config || (!legacy && !pool) || claim.profile !== config.signature) {
      await finish(claim, claim.dispatchAt ? 'INTERRUPTED' : 'FAILED', 'AGENT_CONFIGURATION_CHANGED')
      return
    }
    const signal = controller.signal
    let runtime = legacy
    if (!claim.dispatchAt) {
      if (claim.deadline.getTime() <= Date.now()) {
        await finish(claim, 'FAILED', 'AGENT_RUN_TIMEOUT')
        return
      }
      let ready = false
      let selected: RuntimeIdentity | undefined
      let instructions: string | undefined
      let names: ReturnType<typeof toolsForRun> = []
      try {
        const profile = await runProfile(db, claim.id)
        names = toolsForRun(config.tools, claim.appBindings, profile?.policy)
        instructions = profile?.systemPrompt || undefined
        for (const name of names) if (isAppOperation(name)) {
          await authorizeOperation(db, claim.session.ownerId, claim.appBindings, name, null)
        }
        ready = Date.now() < claim.deadline.getTime() && claim.session.agent.enabled &&
          (!instructions || Boolean(config.profilePrompts)) && claim.agentVersion === claim.session.agent.version
        if (ready && pool) {
          for (const candidate of await pool.candidates()) {
            const occupied = await db.agentRun.count({ where: { runtimeServiceId: candidate.entry.id, status: { in: active } } })
            if (occupied || !await handshake(candidate.runtime, config, AbortSignal.any([signal, AbortSignal.timeout(3500)])).catch(() => false)) continue
            runtime = candidate.runtime
            selected = candidate.entry
            break
          }
          if (!selected) return
        } else ready = Boolean(ready && runtime && await handshake(runtime, config, signal))
      } catch {
        // Discovery ist eine lesende Prüfung. Der Lauf wurde noch nicht gesendet.
      }
      if (!ready || !runtime) {
        await finish(claim, 'FAILED', 'AGENT_RUNTIME_UNAVAILABLE')
        return
      }
      const armed = await change(claim, async (row, tx) => {
        if (row.status !== 'QUEUED') return null
        if (pool && selected && !await pool.reserve(tx, selected)) return null
        return { dispatchAt: new Date(), status: 'RUNNING', revision: { increment: 1 }, events: audit(row, 'DISPATCH'),
          ...(selected ? { runtimeServiceId: selected.id, runtimeRevision: selected.revision,
            runtimeEpoch: selected.epoch, runtimeNodeId: selected.nodeId } : {}) }
      })
      if (!armed || armed.status !== 'RUNNING' || !armed.payload) return
      try {
        const proof = delegation(config, armed.id, armed.session.ownerId, armed.deadline, selected)
        const manifest = signedOptions(config, armed.idempotencyKey, proof, armed.deadline, names.map(toolSchema))
        const result = await runtime.submit(armed.payload, armed.idempotencyKey, proof, signal, instructions, manifest)
        if (!result.runId) {
          await finish(claim, result.status === 429 ? 'FAILED' : 'INTERRUPTED',
            result.status === 429 ? 'RUNTIME_BUSY' : 'RUNTIME_IDEMPOTENCY_CONFLICT')
          return
        }
        await change(claim, (row) => ({
          runtimeId: result.runId!, payload: null, revision: { increment: 1 },
          events: audit(row, result.replayed ? 'RUNTIME_REPLAY' : 'RUNTIME_ACCEPTED'),
        }))
      } catch {
        if (!signal.aborted) await finish(claim, 'INTERRUPTED', 'DISPATCH_UNKNOWN')
      }
      return
    }

    if (pool) {
      const match = (await pool.candidates()).find(({ entry }) => entry.id === claim.runtimeServiceId &&
        entry.revision === claim.runtimeRevision && entry.epoch === claim.runtimeEpoch)
      if (!match) {
        await finish(claim, 'INTERRUPTED', 'AGENT_RUNTIME_REVOKED_OR_OFFLINE')
        return
      }
      runtime = match.runtime
    }
    if (!claim.runtimeId || !runtime) {
      await finish(claim, 'INTERRUPTED', 'DISPATCH_UNKNOWN')
      return
    }
    if (claim.status !== 'CANCEL_REQUESTED') {
      const child = claim.steps.find((step) => step.job && terminal(step.job.status) && step.job.status !== 'SUCCEEDED')?.job
      if (child) {
        const reason = child.reason === 'QUEUE_TIMEOUT' ? 'AGENT_MODEL_QUEUE_TIMEOUT' :
          child.reason === 'AGENT_CALLBACK_TIMEOUT' || child.reason?.startsWith('PROVIDER_') && child.reason.endsWith('TIMEOUT') ? 'AGENT_MODEL_TIMEOUT' :
          child.status === 'CANCELLED' ? 'AGENT_MODEL_CANCELLED' :
          child.held || child.status === 'INTERRUPTED' ? 'AGENT_MODEL_INTERRUPTED' : 'AGENT_MODEL_FAILED'
        await finish(claim, reason === 'AGENT_MODEL_INTERRUPTED' ? 'INTERRUPTED' : 'FAILED', reason)
        await runtime.cancel(claim.runtimeId, false, signal).catch(() => false)
        return
      }
    }
    let status: Awaited<ReturnType<Hermes['status']>>
    try {
      status = await runtime.status(claim.runtimeId, signal)
    } catch (error) {
      if (Date.now() >= claim.deadline.getTime()) await finish(claim, 'INTERRUPTED', 'RUNTIME_TIMEOUT')
      else if (['invalid_response', 'blocked', 'unauthorized'].includes(failureState(error))) {
        await finish(claim, 'INTERRUPTED', 'RUNTIME_STATUS_INVALID')
      }
      return
    }
    const overdue = Date.now() >= claim.deadline.getTime()
    if (!status || ['unknown', 'interrupted'].includes(status.status)) {
      await finish(claim, 'INTERRUPTED', 'RUNTIME_STATE_UNKNOWN')
      return
    }
    if ((claim.generation !== null && status.execution_generation != null && claim.generation !== status.execution_generation) ||
        (claim.admissionId && status.admission_id && claim.admissionId !== status.admission_id) ||
        (claim.runtimeSession && status.session_id && claim.runtimeSession !== status.session_id)) {
      await finish(claim, 'INTERRUPTED', 'RUNTIME_IDENTITY_CHANGED')
      return
    }
    const hasControls = Object.keys(status.pending_controls ?? {}).length > 0 ||
      ['waiting_for_approval', 'waiting_for_tool'].includes(status.status)
    if (status.status === 'cancelled' || status.status === 'failed') {
      const deadline = status.reason === 'run_deadline' || claim.reason === 'AGENT_RUN_TIMEOUT' || overdue
      const cancelled = claim.reason === 'CANCELLED_BY_USER' || (!deadline && status.status === 'cancelled')
      await finish(claim, cancelled ? 'CANCELLED' : 'FAILED',
        cancelled ? claim.reason ?? 'RUNTIME_CANCELLED' : deadline ? 'AGENT_RUN_TIMEOUT' : 'RUNTIME_FAILED', undefined, runStatus(status))
      return
    }
    if (claim.status === 'CANCEL_REQUESTED' || overdue || hasControls || !claim.session.agent.enabled ||
        claim.agentVersion !== claim.session.agent.version) {
      const armed = await change(claim, async (row, tx) => {
        if (row.controlAt) return null
        const reason = row.reason ?? (overdue ? 'AGENT_RUN_TIMEOUT' : hasControls ? 'RUNTIME_CONTROL_UNSUPPORTED' : 'AGENT_DISABLED')
        await jobs.cancelAgentChildren(tx, row.session.ownerId, row.id, reason)
        return { controlAt: new Date(), status: 'CANCEL_REQUESTED', revision: { increment: 1 },
          reason, events: audit(row, 'STOP_REQUESTED') }
      })
      if (armed?.controlAt && !claim.controlAt) await runtime.cancel(claim.runtimeId, status.status === 'queued', signal).catch(() => false)
      if (status.status === 'completed' && overdue && claim.reason !== 'CANCELLED_BY_USER') {
        await finish(claim, 'FAILED', 'AGENT_RUN_TIMEOUT')
      } else if (status.status === 'completed' ||
          (claim.controlAt && Date.now() - claim.controlAt.getTime() >= 15000)) {
        await finish(claim, 'INTERRUPTED', 'CANCEL_UNCONFIRMED')
      }
      return
    }
    if (status.status === 'completed') {
      const output = status.output
      if (typeof output !== 'string' || Buffer.byteLength(output) > 262144) {
        await finish(claim, 'FAILED', 'RUNTIME_OUTPUT_INVALID')
      } else {
        await finish(claim, 'SUCCEEDED', null, output, runStatus(status))
      }
      return
    }
    if (!['queued', 'running'].includes(status.status)) {
      await finish(claim, 'INTERRUPTED', 'RUNTIME_STATE_UNKNOWN')
      return
    }
    await change(claim, () => ({ runtimeSession: status.session_id ?? claim.runtimeSession,
      admissionId: status.admission_id ?? claim.admissionId, generation: status.execution_generation ?? claim.generation }))
    // Kurze SSE-Zeitfenster lassen Status- und Stop-Abfragen auch ohne Events weiterlaufen.
    try {
      await runtime.events(claim.runtimeId, claim.cursor,
        AbortSignal.any([signal, AbortSignal.timeout(1600)]), (frame) => event(claim, frame))
    } catch {
      // Beim nächsten Claim wird Status vor der Wiederverbindung gelesen.
    }
  }

  async function once() {
    await jobs.expire()
    if (sweepAt <= Date.now()) {
      sweepAt = Date.now() + 15000
      await store.expire()
      const cancelled = await db.agentRun.findMany({ where: { status: { in: ['FAILED', 'INTERRUPTED', 'CANCELLED'] },
        steps: { some: { job: { status: { in: ['QUEUED', 'WAITING_RESOURCES', 'RUNNING'] } } } } },
        take: 16, include: runDetails })
      for (const run of cancelled) await cancelChildren(run)
    }
    const claims = await Promise.all(Array.from({ length: 2 }, () => store.claim(randomUUID())))
    await Promise.all(claims.map(async (claim) => {
      if (!claim) return
      try {
        await observe(claim)
      } finally {
        await db.agentRun.updateMany({ where: { id: claim.id, worker: claim.worker },
          data: { worker: null, leaseUntil: null } })
      }
    }))
  }
  return {
    once,
    start() {
      if (timer || controller.signal.aborted) return
      timer = setInterval(() => {
        pulse ??= once().catch(() => log('error', 'agent_orchestration_unavailable')).finally(() => { pulse = undefined })
      }, 1000)
    },
    async stop() {
      clearInterval(timer)
      controller.abort()
      await pulse
    },
  }
}
