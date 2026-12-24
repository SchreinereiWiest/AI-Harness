import type { GpuReading } from './compute.js'

export type JobKind = 'CHAT' | 'EMBED'
export type JobStatus = 'QUEUED' | 'WAITING_RESOURCES' | 'RUNNING' | 'CANCEL_REQUESTED' |
  'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'INTERRUPTED'

export interface ModelPolicy {
  name: string
  digest?: string
  kinds: JobKind[]
  maxContext: number
  memoryMiB?: number
  residentMiB?: number
  exclusiveTest?: boolean
  thinking?: boolean
}

export interface NodeInferencePolicy {
  url: string | null
  enabled: boolean
  drain: boolean
  slots: number
  reserveMiB: number
  models: ModelPolicy[]
}

export interface InferenceModel {
  nodeId: string
  name: string
  digest: string | null
}

type JobSelection = {
  model: InferenceModel
  routing: 'MANUAL' | 'AUTO'
  contextTokens: number
}

export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string }

export type InferenceRequest = JobSelection & (
  | { kind: 'CHAT'; messages: ChatMessage[]; outputTokens: number; temperature?: number; thinking?: boolean }
  | { kind: 'EMBED'; input: string[] }
)

export interface InferenceOption {
  model: InferenceModel
  nodeName: string
  policy: ModelPolicy | null
  available: boolean
  reason: string | null
}

export interface JobUsage {
  queueMs: number | null
  runtimeMs: number | null
  ttftMs: number | null
  providerMs: number | null
  loadMs: number | null
  promptTokens: number | null
  outputTokens: number | null
  promptPerSecond: number | null
  outputPerSecond: number | null
}

export interface JobEvent {
  at: string
  status: JobStatus
  reason: string | null
}

export interface JobView {
  id: string
  own: boolean
  kind: JobKind
  status: JobStatus
  priority: 'INTERACTIVE' | 'NORMAL'
  model: InferenceModel
  routing: 'MANUAL' | 'AUTO'
  assignedNodeId: string | null
  assignedNodeName: string | null
  assignedDigest: string | null
  reason: string | null
  decision: string | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  retryOfId: string | null
  reservedMiB: number | null
  held: boolean
  canRetry: boolean
  usage: JobUsage
  events: JobEvent[]
}

export interface JobResult {
  job: JobView
  text: string | null
  embeddings: number[][] | null
  revision: number
}

export interface NodeInferenceStatus {
  id: string
  name: string
  enabled: boolean
  drain: boolean
  slots: number
  reservedMiB: number
  running: number
  waiting: number
  held: boolean
  admissible: boolean
  reason: string | null
  lastDecision: string | null
  gpus: GpuReading[]
}

export interface InferenceOverview {
  running: number
  waiting: number
  finished: number
  errors: number
  nodes: NodeInferenceStatus[]
}
