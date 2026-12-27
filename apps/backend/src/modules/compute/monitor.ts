import type { ComputeNodeStatus, ServiceState } from '@ai-harness/shared'
import type { createOllamaAdapter, CatalogEntry, RunningEntry } from '../../adapters/compute/ollama.js'
import type { createNvidiaAdapter, TelemetrySample } from '../../adapters/compute/nvidia.js'
import { log } from '../../logging.js'
import { modelInventory } from '../models/inventory.js'
import type { readComputeConfig } from './config.js'
import { collect, failObservation, mergeGpuSamples, observation, serviceView, type GpuHistory } from './observations.js'
import { nodeReference, type RegisteredNode } from './registry.js'

type OllamaAdapter = ReturnType<typeof createOllamaAdapter>
type NvidiaAdapter = ReturnType<typeof createNvidiaAdapter>
type ComputeConfig = ReturnType<typeof readComputeConfig>
type PollKind = 'ollama' | 'telemetry'

function entryFor(node: RegisteredNode, dueAt = Date.now()) {
  return {
    node, controller: new AbortController(),
    version: observation<string>(), catalog: observation<CatalogEntry[]>(),
    running: observation<RunningEntry[]>(), telemetry: observation<TelemetrySample>(),
    history: { measuredAt: null, gpus: [] } as GpuHistory,
    ollamaJob: { dueAt, failures: 0, pending: false },
    telemetryJob: { dueAt, failures: 0, pending: false },
  }
}

type Entry = ReturnType<typeof entryFor>
type Job = Entry['ollamaJob']

function sameConnection(left: RegisteredNode, right: RegisteredNode) {
  return left.enabled === right.enabled && left.backend === right.backend &&
    left.ollamaUrl === right.ollamaUrl && left.telemetryUrl === right.telemetryUrl
}

function availability(node: RegisteredNode, kind: PollKind): ServiceState {
  if (!node.enabled) return 'disabled'
  return kind === 'telemetry' && !node.telemetryUrl ? 'unconfigured' : 'pending'
}

export function createComputeMonitor(
  listNodes: () => Promise<RegisteredNode[]>,
  ollama: OllamaAdapter,
  nvidia: NvidiaAdapter,
  config: ComputeConfig,
) {
  const entries = new Map<string, Entry>()
  const inFlight = new Set<Promise<void>>()
  let timer: NodeJS.Timeout | undefined
  let registryRead: Promise<void> | undefined
  let registryDueAt = 0
  let stopping = false
  const gpuMaxAge = Math.max(15_000, config.COMPUTE_GPU_POLL_MS * 3)
  const modelMaxAge = config.COMPUTE_MODEL_POLL_MS * 3

  function register(node: RegisteredNode) {
    const previous = entries.get(node.id)
    if (previous && previous.node.updatedAt > node.updatedAt) return previous
    if (previous && sameConnection(previous.node, node)) {
      previous.node = node
      return previous
    }
    // Ein Wechsel der Verbindung verwirft den Cache und bricht laufende Prüfungen ab.
    previous?.controller.abort()
    const entry = entryFor(node)
    entries.set(node.id, entry)
    return entry
  }

  async function pollOllama(entry: Entry, signal: AbortSignal) {
    const url = entry.node.ollamaUrl
    const online = await collect(entry.version, () => ollama.version(url, signal), signal)
    if (signal.aborted) return false
    if (!online) {
      failObservation(entry.catalog, entry.version.state)
      failObservation(entry.running, entry.version.state)
      return false
    }
    const catalog = await collect(entry.catalog, () => ollama.catalog(url, signal), signal)
    if (signal.aborted) return false
    const running = await collect(entry.running, () => ollama.running(url, signal), signal)
    return catalog && running
  }

  async function pollTelemetry(entry: Entry, signal: AbortSignal) {
    const online = await collect(entry.telemetry, () => nvidia(entry.node.telemetryUrl!, signal), signal)
    const sample = entry.telemetry.value
    if (!online || signal.aborted || !sample) return false
    entry.history = mergeGpuSamples(entry.history, sample)
    const age = Date.now() - Date.parse(sample.measuredAt)
    return sample.collection === 'ok' && age <= gpuMaxAge
  }

  function run(entry: Entry, job: Job, kind: PollKind) {
    job.pending = true
    const signal = entry.controller.signal
    const interval = kind === 'ollama' ? config.COMPUTE_MODEL_POLL_MS : config.COMPUTE_GPU_POLL_MS
    const poll = kind === 'ollama' ? pollOllama : pollTelemetry
    const task = poll(entry, signal).then((success) => {
      job.failures = success ? 0 : Math.min(job.failures + 1, 6)
      const delay = Math.min(interval * 2 ** job.failures, Math.max(interval, 120_000))
      job.dueAt = Date.now() + delay
    }).catch(() => {
      job.dueAt = Date.now() + interval
      log('error', 'compute_poll_failed', { service: kind })
    }).finally(() => {
      job.pending = false
      inFlight.delete(task)
      pump()
    })
    inFlight.add(task)
  }

  function pump() {
    if (!timer || stopping || inFlight.size >= config.COMPUTE_CONCURRENCY) return
    const now = Date.now()
    const jobs: Array<{ entry: Entry; job: Job; kind: PollKind }> = []
    for (const entry of entries.values()) {
      if (!entry.node.enabled) continue
      jobs.push({ entry, job: entry.ollamaJob, kind: 'ollama' })
      if (entry.node.telemetryUrl) jobs.push({ entry, job: entry.telemetryJob, kind: 'telemetry' })
    }
    // Älteste fällige Prüfungen zuerst. Ein laufender Job belegt genau einen Platz.
    const due = jobs.filter(({ job }) => !job.pending && job.dueAt <= now)
      .sort((a, b) => a.job.dueAt - b.job.dueAt)
      .slice(0, config.COMPUTE_CONCURRENCY - inFlight.size)
    for (const { entry, job, kind } of due) run(entry, job, kind)
  }

  function tick() {
    pump()
    if (registryRead || stopping || registryDueAt > Date.now()) return
    registryRead = listNodes().then((nodes) => {
      if (stopping) return
      for (const node of nodes) register(node)
      pump()
    }).catch(() => log('error', 'compute_registry_unavailable')).finally(() => {
      registryDueAt = Date.now() + 5000
      registryRead = undefined
    })
  }

  function current(node: RegisteredNode) {
    const entry = entries.get(node.id)
    // Lesezugriffe verwenden Messdaten der aktuell gespeicherten Verbindung aus dem lokalen Cache.
    return entry && sameConnection(entry.node, node) ? entry : entryFor(node)
  }

  return {
    start() {
      if (timer || stopping) return
      timer = setInterval(tick, 1000)
      timer.unref()
      tick()
    },
    async stop() {
      stopping = true
      clearInterval(timer)
      for (const entry of entries.values()) entry.controller.abort()
      await Promise.all([registryRead, ...inFlight])
    },
    register,
    check(node: RegisteredNode, minInterval = 3000) {
      const entry = register(node)
      const now = Date.now()
      // Wiederholte Anfragen und gezielte Checks teilen den laufenden Polling-Durchgang.
      if ((!entry.ollamaJob.failures || minInterval === 3000) &&
          (entry.running.checkedAt ?? entry.version.checkedAt ?? 0) <= now - minInterval) {
        entry.ollamaJob.dueAt = Math.min(entry.ollamaJob.dueAt, now)
      }
      if ((!entry.telemetryJob.failures || minInterval === 3000) &&
          (entry.telemetry.checkedAt ?? 0) <= now - minInterval) {
        entry.telemetryJob.dueAt = Math.min(entry.telemetryJob.dueAt, now)
      }
      pump()
    },
    inferenceObservation(node: RegisteredNode) {
      const { running, telemetry, history } = current(node)
      return {
        runningFrom: running.sampledFrom ?? 0,
        gpuFrom: Math.min(telemetry.sampledFrom ?? 0, Date.parse(history.measuredAt ?? '') || 0),
      }
    },
    nodeStatus(node: RegisteredNode): ComputeNodeStatus {
      const entry = current(node)
      const now = Date.now()
      const ollama = serviceView(entry.version, availability(node, 'ollama'), modelMaxAge, now)
      const telemetry = serviceView(entry.telemetry, availability(node, 'telemetry'), gpuMaxAge, now)
      const sample = entry.telemetry.value
      const { history } = entry
      const aged = history.measuredAt !== null && now - Date.parse(history.measuredAt) > gpuMaxAge
      const gpus = history.gpus.map((gpu) => ({
        ...gpu, stale: gpu.stale || telemetry.stale || aged,
      }))
      let gpuState: ComputeNodeStatus['gpuState']
      if (telemetry.state === 'disabled' || telemetry.state === 'unconfigured' || telemetry.state === 'pending') {
        gpuState = telemetry.state
      } else if (telemetry.state !== 'reachable' || sample?.collection === 'failed') {
        gpuState = 'unavailable'
      } else if (sample?.collection === 'missing') {
        gpuState = 'missing'
      } else if (aged || telemetry.stale) {
        gpuState = 'stale'
      } else {
        gpuState = gpus.every((gpu) => gpu.state === 'available' && !gpu.stale && !gpu.inconsistentFields.length)
          ? 'available' : 'degraded'
      }
      return { ...nodeReference(node), ollama, telemetry, backendVersion: entry.version.value,
        gpuState, gpus, gpuMeasuredAt: history.measuredAt }
    },
    models(node: RegisteredNode) {
      const entry = current(node)
      const now = Date.now()
      const state = availability(node, 'ollama')
      const catalog = serviceView(entry.catalog, state, modelMaxAge, now)
      const running = serviceView(entry.running, state, modelMaxAge, now)
      return modelInventory(nodeReference(node), catalog, running, entry.catalog.value ?? [], entry.running.value ?? [])
    },
  }
}

export type ComputeMonitor = ReturnType<typeof createComputeMonitor>
