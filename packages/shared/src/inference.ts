import type { ArtifactInputRef } from './results.js'
import type { GpuReading } from './compute.js'

export type JobKind = 'CHAT' | 'EMBED' | 'VISION' | 'RENDER' | 'MULTIMODAL_EMBED'
export type JobStatus = 'QUEUED' | 'WAITING_RESOURCES' | 'RUNNING' | 'CANCEL_REQUESTED' |
  'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'INTERRUPTED'

export interface ModelPolicy {
  name: string
  digest?: string
  kinds: JobKind[]
  maxContext: number
  defaultOutput?: number
  maxOutput?: number
  timeoutMs?: number
  memoryMiB?: number
  residentMiB?: number
  exclusiveTest?: boolean
  thinking?: boolean
  agent?: boolean
  agentTools?: boolean
  vision?: 'ollama-vision-v1'
}

export interface NodeInferencePolicy {
  url: string | null
  enabled: boolean
  drain: boolean
  slots: number
  reserveMiB: number
  models: ModelPolicy[]
  residency?: ModelResidencyPolicy
}

export type ModelResidencyPolicy = { mode: 'UNMANAGED' } |
  { mode: 'BOUNDED_TTL'; keepAliveSeconds: number; modelSlots: number }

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
  | { kind: 'MULTIMODAL_EMBED'; contract: 'local-multimodal-embedding-v1'; space: string; preprocessing: string;
    value: { modality: 'image'; image: ArtifactInputRef } | { modality: 'text'; text: string } }
  | { kind: 'RENDER'; contract: 'comfy-text-to-image-v1'; turnId: string; prompt: string; seed: number;
    size: '512x512' | '512x768' | '768x512'; steps: number }
  | { kind: 'VISION'; contract: 'ollama-vision-v1'; image: ArtifactInputRef; outputTokens: number }
)

export type AgentToolCall = { id: string; name: string; arguments: Record<string, string | number | boolean | string[] | Record<string, string | number>[]> }
export type AgentMessage = ChatMessage | { role: 'assistant'; content: string; calls: AgentToolCall[] } |
  { role: 'tool'; content: string; callId: string; name: string }
export type AgentModelRequest = JobSelection & {
  kind: 'CHAT'; agent: true; messages: AgentMessage[]; outputTokens: number; thinking: boolean; tools: string[]; localOnly?: true; allowedNodes?: string[]
}
export type ScheduledInference = InferenceRequest | AgentModelRequest

export interface InferenceOption {
  model: InferenceModel
  nodeName: string
  policy: ModelPolicy | null
  available: boolean
  reason: string | null
}

export interface JobUsage {
  finishReason?: 'length'
  queueMs: number | null
  resourceWaitMs?: number | null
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
  agentRunId?: string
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
