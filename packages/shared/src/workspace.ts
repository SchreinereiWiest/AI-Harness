import type { AgentRunView, AgentStatus } from './agents.js'
import type { JobStatus, JobView, JobKind } from './inference.js'

export type ChatMode = 'DIRECT' | 'AGENT'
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
}

export interface ConversationSnapshot {
  conversation: ConversationSummary
  recent: Page<ChatTurn>
}

export interface ChatCapability {
  mode: ChatMode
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
export type TaskDetail = { type: 'job'; job: JobView; conversationId: string | null } |
  { type: 'run'; run: AgentRunView; conversationId: string | null }
