import { multimodalDeployment, permitsMultimodal, type MultimodalDeployment } from './multimodal.js'
import { permitsRender, renderDeployment, type RenderDeployment } from './render.js'
import type { ComputeNodeStatus, ScheduledInference, ModelDeployment, NodeModels } from '@ai-harness/shared'
import { maxOutput } from './validation.js'
import type { ComputeModule } from '../compute/index.js'
import { inferenceConfiguration, type RegisteredNode } from '../compute/registry.js'

export type Snapshot = {
  node: RegisteredNode; status: ComputeNodeStatus; inventory: NodeModels; inferenceAllowed: boolean
  residencyVersion?: string
  render?: RenderDeployment
  multimodal?: MultimodalDeployment
  observation?: { runningFrom: number; gpuFrom: number }
}
export type Reservation = { nodeId: string | null; reservedMiB: number | null; held: boolean; decision: string | null
  modelName?: string; assignedDigest?: string | null }
export type Switch = {
  nodeId: string; jobId: string; requestedAt: Date; residentModels: string[]; releaseObservedAt: Date | null
}
type AdmissionState = {
  now: number; jobId: string; createdAt: number
  switches: Switch[]; completed: Map<string, number>
  releaseUnconfirmed: boolean
}

export async function snapshots(compute: ComputeModule, refreshResidency = false): Promise<Snapshot[]> {
  const [render, multimodal] = await Promise.all([renderDeployment(compute), multimodalDeployment(compute)])
  return Promise.all((await compute.registry.list()).map(async (node) => {
    const managed = inferenceConfiguration(node).residency.mode === 'BOUNDED_TTL'
    if (refreshResidency && managed && node.inferenceEnabled && !node.inferenceDrain) compute.monitor.check(node, 1000)
    return {
      node, inferenceAllowed: Boolean(node.inferenceUrl && await compute.policy.approvedEndpoint('inference', node.inferenceUrl)),
      ...(managed && node.inferenceUrl ? {
        residencyVersion: compute.policy.ollamaResidency(node.inferenceUrl, node.ollamaUrl)?.version,
        observation: compute.monitor.inferenceObservation(node),
      } : {}),
      render: render?.nodeId === node.id ? render : undefined,
      multimodal: multimodal?.nodeId === node.id ? multimodal : undefined,
      status: compute.monitor.nodeStatus(node), inventory: compute.monitor.models(node),
    }
  }))
}

function fresh(check: ComputeNodeStatus['ollama']) {
  return check.state === 'reachable' && !check.stale
}

export function policyFor(snapshot: Snapshot, model: ModelDeployment) {
  return inferenceConfiguration(snapshot.node).models.find((policy) =>
    policy.name === model.name && (!policy.digest || policy.digest === model.digest))
}

export function nodeBlockReason(snapshot: Snapshot) {
  const { node, status, inventory } = snapshot
  if (!node.enabled || !node.inferenceEnabled || !node.inferenceUrl) return 'INFERENCE_DISABLED'
  if (!snapshot.inferenceAllowed) return 'INFERENCE_TARGET_BLOCKED'
  if (node.inferenceDrain) return 'NODE_DRAINING'
  if (!fresh(status.ollama)) return 'NODE_OFFLINE'
  if (inferenceConfiguration(node).residency.mode === 'BOUNDED_TTL' &&
      (!snapshot.residencyVersion || status.backendVersion !== snapshot.residencyVersion)) return 'RESIDENCY_UNSUPPORTED'
  if (!fresh(inventory.catalog) || !fresh(inventory.running)) return 'MODEL_STATE_UNAVAILABLE'
  if (!fresh(status.telemetry) || status.gpuState !== 'available' || !status.gpus.length) return 'TELEMETRY_UNAVAILABLE'
  if (status.gpus.some((gpu) => gpu.stale || gpu.state !== 'available' || gpu.inconsistentFields.length ||
    gpu.memoryFreeBytes === null || !gpu.memoryTotalBytes || gpu.utilizationPercent === null ||
    gpu.memoryFreeBytes < 0 || gpu.memoryFreeBytes > gpu.memoryTotalBytes)) {
    return 'TELEMETRY_UNAVAILABLE'
  }
  return null
}

type Candidate = {
  node: RegisteredNode
  model: ModelDeployment
  reserve: number
  free: number
  active: number
  loaded: boolean
  exclusive: boolean
  keepAliveSeconds?: number
  timeoutMs?: number
  released: boolean
}

export function routeJob(input: ScheduledInference, nodes: Snapshot[], reservations: Reservation[], state?: AdmissionState) {
  const candidates: Candidate[] = []
  const switches: { node: RegisteredNode; residentModels: string[]; expiresAt: number }[] = []
  const reasons = new Set<string>()
  const now = state?.now ?? Date.now()
  let release: { nodeId: string; at: Date | null } | undefined
  for (const snapshot of nodes) {
    if ('agent' in input && input.allowedNodes && !input.allowedNodes.includes(snapshot.node.id)) continue
    if ((input.routing === 'MANUAL' || !input.model.digest) && snapshot.node.id !== input.model.nodeId) continue
    const blocked = nodeBlockReason(snapshot)
    if (blocked) {
      reasons.add(blocked)
      continue
    }

    if (input.kind === 'RENDER' || input.kind === 'MULTIMODAL_EMBED') {
      const render = input.kind === 'RENDER' ? permitsRender(input, snapshot.render) : undefined
      const embedding = input.kind === 'MULTIMODAL_EMBED' ? permitsMultimodal(input, snapshot.multimodal) : undefined
      const estimate = render?.template.estimatedMiB ?? embedding?.estimatedMiB
      const timeoutMs = render?.timeoutMs ?? embedding?.timeoutMs
      const { node, status } = snapshot
      if (!estimate || !input.model.digest) {
        reasons.add(input.kind === 'RENDER' ? 'RENDER_UNAVAILABLE' : 'MODEL_NOT_ELIGIBLE')
        continue
      }
      const active = reservations.filter(item => item.nodeId === node.id)
      if (active.length || state?.switches.some(item => item.nodeId === node.id)) {
        reasons.add(active.some(item => item.held) ? 'NODE_HELD' : 'CAPACITY_EXHAUSTED')
        continue
      }
      const free = Math.floor(Math.max(...status.gpus.map(gpu => gpu.memoryFreeBytes!)) / 2 ** 20) - node.inferenceReserveMiB
      if (free < estimate) {
        reasons.add('INSUFFICIENT_VRAM')
        continue
      }
      if (status.gpus.some(gpu => gpu.utilizationPercent! > 10)) {
        reasons.add('GPU_BUSY')
        continue
      }
      const model: ModelDeployment = {
        name: input.model.name, digest: input.model.digest, family: render ? 'ComfyUI' : 'multimodal', quantization: null,
        capabilities: [input.kind], installed: true, loadState: 'unknown', diskBytes: null,
        vramBytes: null, contextLength: null,
      }
      candidates.push({ node, model, reserve: estimate, free, active: 0,
        loaded: false, exclusive: true, released: false, timeoutMs })
      continue
    }
    const model = snapshot.inventory.models.find((value) => value.installed === true &&
      value.name === input.model.name && (!input.model.digest || value.digest === input.model.digest))
    const policy = model && policyFor(snapshot, model)
    if (!model || !policy || !policy.kinds.includes(input.kind) || input.contextTokens > policy.maxContext ||
        (input.kind === 'VISION' && (policy.vision !== input.contract || input.outputTokens > maxOutput(policy))) ||
        (input.kind === 'CHAT' && ((input.thinking && !policy.thinking) || input.outputTokens > maxOutput(policy))) ||
        ('agent' in input && (!policy.agent || !policy.memoryMiB || policy.digest !== input.model.digest ||
          (input.tools.length > 0 && !policy.agentTools)))) {
      reasons.add('MODEL_NOT_ELIGIBLE')
      continue
    }

    const { node, status } = snapshot
    const planned = state?.switches.find((value) => value.nodeId === node.id)
    if (planned && planned.jobId !== state?.jobId) {
      reasons.add('MODEL_SWITCH_RESERVED')
      continue
    }
    const residency = inferenceConfiguration(node).residency
    const managed = residency.mode === 'BOUNDED_TTL'
    const active = reservations.filter((reservation) => reservation.nodeId === node.id)
    if (active.some((reservation) => reservation.held)) {
      reasons.add('NODE_HELD')
      continue
    }
    const fence = Math.max(planned?.requestedAt.getTime() ?? 0, state?.completed.get(node.id) ?? 0)
    if (managed && (!snapshot.observation ||
      Math.min(snapshot.observation.runningFrom, snapshot.observation.gpuFrom) <= Math.max(fence, now - 5000))) {
      reasons.add('MODEL_AWAITING_TELEMETRY')
      continue
    }
    const residents = snapshot.inventory.models.filter((value) => value.loadState === 'loaded')
    const released = Boolean(planned?.residentModels.some((id) => !residents.some((value) => residentIdentity(value) === id)))
    if (managed && planned && !active.length) {
      const observedAt = Date.parse(snapshot.inventory.running.successfulAt ?? '')
      const previous = planned.releaseObservedAt?.getTime()
      if (released && (!Number.isFinite(observedAt) || observedAt < (previous ?? fence) ||
        snapshot.observation!.gpuFrom <= (previous ?? observedAt))) {
        if (!previous && observedAt > fence) release = { nodeId: node.id, at: new Date(observedAt) }
        reasons.add('MODEL_AWAITING_TELEMETRY')
        continue
      }
      if (!released && previous && observedAt >= previous) release = { nodeId: node.id, at: null }
    }
    const loaded = model.loadState === 'loaded' && (!managed || Boolean(model.digest &&
      model.residentDigest === model.digest && model.contextLength === input.contextTokens &&
      model.vramBytes && model.vramBytes <= status.gpus.reduce((sum, gpu) => sum + gpu.memoryTotalBytes! - gpu.memoryFreeBytes!, 0) &&
      Date.parse(model.expiresAt ?? '') > now + 1000))
    const estimate = loaded ? policy.residentMiB ?? policy.memoryMiB : policy.memoryMiB
    const exclusive = !estimate && input.routing === 'MANUAL' && policy.exclusiveTest === true
    if (!estimate && !exclusive) {
      reasons.add('MEMORY_ESTIMATE_REQUIRED')
      continue
    }

    // Node-weite Reservierungen werden konservativ von der besten Einzel-GPU abgezogen.
    const committed = active.reduce((total, reservation) => total + (reservation.reservedMiB ?? 0), 0)
    const gpuFree = Math.floor(Math.max(...status.gpus.map((gpu) => gpu.memoryFreeBytes!)) / 2 ** 20)
    const free = gpuFree - committed - node.inferenceReserveMiB
    const outOfMemory = free <= 0 || Boolean(estimate && free < estimate) || (exclusive && (
      active.length > 0 || residents.length > 0 ||
      status.gpus.some((gpu) => gpu.memoryFreeBytes! < gpu.memoryTotalBytes! * 0.8)
    ))
    const needsSwitch = managed && !loaded && residents.length > 0 && (outOfMemory || residents.length >= residency.modelSlots)
    if (needsSwitch) {
      const max = Math.floor(Math.max(...status.gpus.map((gpu) => gpu.memoryTotalBytes!)) / 2 ** 20)
      const expiries = residents.map((value) => Date.parse(value.expiresAt ?? ''))
      const expiresAt = Math.max(...expiries)
      const bounded = expiries.every((time) => Number.isFinite(time) && time <= now + (residency.keepAliveSeconds + 3) * 1000)
      if (planned) reasons.add('MODEL_AWAITING_RELEASE')
      else if (!estimate || max - node.inferenceReserveMiB < estimate) reasons.add('INSUFFICIENT_VRAM')
      else if (state?.releaseUnconfirmed) reasons.add('MODEL_RELEASE_UNCONFIRMED')
      else if (!bounded && !active.length) reasons.add('MODEL_RESIDENCY_EXTERNAL')
      else if (state && now - state.createdAt >= 1000) {
        switches.push({ node, residentModels: residents.map(residentIdentity), expiresAt: Number.isFinite(expiresAt) ? expiresAt : now })
      } else reasons.add('MODEL_SWITCH_NEEDED')
      continue
    }
    if (active.length >= node.inferenceSlots || active.some((job) => job.decision === 'EXCLUSIVE_TEST' || job.decision === 'RENDER_EXCLUSIVE' || job.decision === 'MULTIMODAL_EXCLUSIVE') ||
      (managed && active.length > 0 && (!loaded || planned ||
        active.some((job) => job.modelName !== model.name || job.assignedDigest !== model.digest)))) {
      reasons.add('CAPACITY_EXHAUSTED')
      continue
    }
    // Eine beschäftigte GPU kann auch von einem anderen Client belegt sein.
    if (!active.length && status.gpus.some((gpu) => gpu.utilizationPercent! > 10)) {
      reasons.add('GPU_BUSY')
      continue
    }
    if (outOfMemory) {
      reasons.add('INSUFFICIENT_VRAM')
      continue
    }
    candidates.push({ node, model, reserve: exclusive ? free : estimate!, free, active: active.length, loaded, exclusive, released,
      keepAliveSeconds: managed ? residency.keepAliveSeconds : undefined, timeoutMs: policy.timeoutMs })
  }
  candidates.sort((a, b) => Number(b.loaded) - Number(a.loaded) || b.free - a.free ||
    a.active - b.active || a.node.id.localeCompare(b.node.id))
  const selected = candidates[0]
  switches.sort((a, b) => a.expiresAt - b.expiresAt || a.node.id.localeCompare(b.node.id))
  return selected ? {
    selected, switch: undefined, release: undefined, reason: input.kind === 'RENDER' ? 'RENDER_EXCLUSIVE' :
      input.kind === 'MULTIMODAL_EMBED' ? 'MULTIMODAL_EXCLUSIVE' : selected.exclusive ? 'EXCLUSIVE_TEST' : input.routing === 'MANUAL' ? 'MANUAL_NODE' :
      selected.loaded ? 'RESIDENT_MODEL' : 'AVAILABLE_VRAM',
  } : {
    selected: null, release, switch: state?.switches.some((value) => value.jobId === state.jobId) ? undefined : switches[0], reason: [
      'NODE_HELD', 'MODEL_AWAITING_RELEASE', 'MODEL_AWAITING_TELEMETRY', 'MODEL_RELEASE_UNCONFIRMED',
      'MODEL_SWITCH_NEEDED', 'MODEL_SWITCH_RESERVED',
      'CAPACITY_EXHAUSTED', 'GPU_BUSY', 'MODEL_RESIDENCY_EXTERNAL', 'INSUFFICIENT_VRAM', 'TELEMETRY_UNAVAILABLE',
      'MEMORY_ESTIMATE_REQUIRED', 'RENDER_UNAVAILABLE', 'MODEL_STATE_UNAVAILABLE', 'MODEL_NOT_ELIGIBLE', 'NODE_DRAINING',
      'RESIDENCY_UNSUPPORTED', 'NODE_OFFLINE', 'INFERENCE_TARGET_BLOCKED', 'INFERENCE_DISABLED',
    ].find((code) => reasons.has(code)) ?? 'NO_ELIGIBLE_NODE',
  }
}

function residentIdentity(model: ModelDeployment) {
  return JSON.stringify([model.name, model.residentDigest ?? model.digest])
}
