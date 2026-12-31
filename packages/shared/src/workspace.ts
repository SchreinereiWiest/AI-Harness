import type { AgentRunView, AgentStatus } from './agents.js'
import type { JobStatus, JobView, JobKind, InferenceModel } from './inference.js'

export type ChatMode = 'DIRECT' | 'AGENT'
export type AssistantMode = 'AUTO' | 'DIRECT' | 'AGENT' | 'ANALYSIS' | 'CREATIVE'
export interface AssistantSelection {
  mode?: AssistantMode
  profileId?: string
  model?: InferenceModel
  outputTokens?: number
  context?: 'recent' | 'message'
}
export type ChatSubmission = ({ text: string; voiceId?: string; resultId?: string; resultVersion?: number } & AssistantSelection) |
  ({ action: 'retry' | 'regenerate' | 'continue'; turnId: string } & AssistantSelection)
export interface AssistantProfilePolicy {
  integrationIds?: string[]
  tools?: string[]
  dataClasses?: ('PUBLIC' | 'INTERNAL' | 'PERSONAL' | 'CONFIDENTIAL' | 'RESTRICTED')[]
  allowDrafts?: boolean
  allowWrites?: boolean
  contextTokens?: number
  runtimeMs?: number
  modelCalls?: number
  toolCalls?: number
}
export interface AssistantProfile {
  id: string
  version: number
  enabled: boolean
  name: string
  description: string
  modes: Exclude<AssistantMode, 'AUTO'>[]
  models: InferenceModel[]
  defaultOutput?: number
  maxOutput?: number
  systemPrompt?: string
  policy?: AssistantProfilePolicy
}
export interface AssistantOptions {
  modes: ChatCapability[]
  profiles: AssistantProfile[]
  models: { model: InferenceModel; maxOutput: number; context: number }[]
}
export interface TurnResolution {
  version: number
  profileId: string
  profileVersion: number
  profileName: string
  requested: AssistantMode
  mode: Exclude<AssistantMode, 'AUTO'>
  reason: 'SELECTED' | 'QUICK_QUESTION' | 'COMPLEX_ANALYSIS' | 'MULTI_STEP' | 'APPLICATION_INTENT'
  classification: 'LOCAL'
  model: string
  context: number
  output: number
  tools: string[]
  resultId?: string
  resultVersion?: number
}
export type TaskType = 'job' | 'run'
export type TaskStatus = JobStatus | AgentStatus
export type TaskStage = 'waiting' | 'active' | 'approval' | 'done' | 'failed' | 'stopped'
export type TaskScope = 'own' | 'global'

export interface Page<T> {
  items: T[]
  nextCursor: string | null
}

export interface ConversationSummary {
  id: string
  title: string
  mode: ChatMode
  archivedAt: string | null
  updatedAt: string
}

export interface ChatTurn {
  id: string
  sequence: number
  revision: number
  createdAt: string
  prompt: string | null
  answer: string | null
  status: TaskStatus
  reason: string | null
  finishReason: 'length' | null
  task: { type: TaskType; id: string }
  originId: string | null
  resolution?: TurnResolution
  voiceId?: string | null
}

export interface ConversationSnapshot {
  conversation: ConversationSummary
  recent: Page<ChatTurn>
}

export interface ChatCapability {
  mode: AssistantMode
  available: boolean
  label: string
}

export interface TaskSummary {
  type: TaskType
  id: string
  title: string
  kind: JobKind | 'AGENT'
  source: 'assistant' | 'inference' | 'agent'
  status: TaskStatus
  stage: TaskStage
  reason: string | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  priority: JobView['priority'] | null
  model: string | null
  node: string | null
  conversationId: string | null
}

export type TaskCounts = Record<TaskStage, number>
type TaskLinks = { conversationId: string | null; turnId?: string; voice?: import('./speech.js').VoiceStage;
  resolution?: TurnResolution }
export type TaskDetail = TaskLinks & ({ type: 'job'; job: JobView } | { type: 'run'; run: AgentRunView })
