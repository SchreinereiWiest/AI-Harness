import type { ComputeNodeStatus, ScheduledInference, ModelDeployment, NodeModels } from '@ai-harness/shared'
import type { ComputeModule } from '../compute/index.js'
import { inferenceConfiguration, type RegisteredNode } from '../compute/registry.js'

export type Snapshot = { node: RegisteredNode; status: ComputeNodeStatus; inventory: NodeModels; inferenceAllowed: boolean }
export type Reservation = { nodeId: string | null; reservedMiB: number | null; held: boolean; decision: string | null }

export async function snapshots(compute: ComputeModule): Promise<Snapshot[]> {
  return (await compute.registry.list()).map((node) => ({
    node, inferenceAllowed: Boolean(node.inferenceUrl && compute.policy.approvedUrl('inference', node.inferenceUrl)),
    status: compute.monitor.nodeStatus(node), inventory: compute.monitor.models(node),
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
  if (!fresh(inventory.catalog) || !fresh(inventory.running)) return 'MODEL_STATE_UNAVAILABLE'
  if (!fresh(status.telemetry) || status.gpuState !== 'available' || !status.gpus.length) return 'TELEMETRY_UNAVAILABLE'
  if (status.gpus.some((gpu) => gpu.stale || gpu.state !== 'available' || gpu.inconsistentFields.length ||
    gpu.memoryFreeBytes === null || !gpu.memoryTotalBytes || gpu.utilizationPercent === null)) {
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
}

export function routeJob(input: ScheduledInference, nodes: Snapshot[], reservations: Reservation[]) {
  const candidates: Candidate[] = []
  const reasons = new Set<string>()
  for (const snapshot of nodes) {
    if ((input.routing === 'MANUAL' || !input.model.digest) && snapshot.node.id !== input.model.nodeId) continue
    const blocked = nodeBlockReason(snapshot)
    if (blocked) {
      reasons.add(blocked)
      continue
    }

    const model = snapshot.inventory.models.find((value) => value.installed === true &&
      value.name === input.model.name && (!input.model.digest || value.digest === input.model.digest))
    const policy = model && policyFor(snapshot, model)
    if (!model || !policy || !policy.kinds.includes(input.kind) || input.contextTokens > policy.maxContext ||
        (input.kind === 'CHAT' && input.thinking && !policy.thinking) ||
        ('agent' in input && (!policy.agent || !policy.memoryMiB || policy.digest !== input.model.digest ||
          (input.tools.length > 0 && !policy.agentTools)))) {
      reasons.add('MODEL_NOT_ELIGIBLE')
      continue
    }

    const { node, status } = snapshot
    const active = reservations.filter((reservation) => reservation.nodeId === node.id)
    if (active.some((reservation) => reservation.held)) {
      reasons.add('NODE_HELD')
      continue
    }
    if (active.length >= node.inferenceSlots || active.some((job) => job.decision === 'EXCLUSIVE_TEST')) {
      reasons.add('CAPACITY_EXHAUSTED')
      continue
    }
    // Eine beschäftigte GPU kann auch von einem anderen Client belegt sein.
    if (!active.length && status.gpus.some((gpu) => gpu.utilizationPercent! > 10)) {
      reasons.add('GPU_BUSY')
      continue
    }
    const loaded = model.loadState === 'loaded'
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
    if (free <= 0 || (estimate && free < estimate) || (exclusive && (
      active.length > 0 || snapshot.inventory.models.some((value) => value.loadState === 'loaded') ||
      status.gpus.some((gpu) => gpu.memoryFreeBytes! < gpu.memoryTotalBytes! * 0.8)
    ))) {
      reasons.add('INSUFFICIENT_VRAM')
      continue
    }
    candidates.push({ node, model, reserve: exclusive ? free : estimate!, free, active: active.length, loaded, exclusive })
  }
  candidates.sort((a, b) => Number(b.loaded) - Number(a.loaded) || b.free - a.free ||
    a.active - b.active || a.node.id.localeCompare(b.node.id))
  const selected = candidates[0]
  return selected ? {
    selected, reason: selected.exclusive ? 'EXCLUSIVE_TEST' : input.routing === 'MANUAL' ? 'MANUAL_NODE' :
      selected.loaded ? 'RESIDENT_MODEL' : 'AVAILABLE_VRAM',
  } : {
    selected: null, reason: [
      'NODE_HELD', 'CAPACITY_EXHAUSTED', 'GPU_BUSY', 'INSUFFICIENT_VRAM', 'TELEMETRY_UNAVAILABLE',
      'MEMORY_ESTIMATE_REQUIRED', 'MODEL_STATE_UNAVAILABLE', 'MODEL_NOT_ELIGIBLE', 'NODE_DRAINING',
      'NODE_OFFLINE', 'INFERENCE_DISABLED',
    ].find((code) => reasons.has(code)) ?? 'NO_ELIGIBLE_NODE',
  }
}
