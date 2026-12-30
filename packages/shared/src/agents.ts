export type AgentStatus = 'QUEUED' | 'RUNNING' | 'WAITING_FOR_TOOL' | 'WAITING_FOR_APPROVAL' |
  'CANCEL_REQUESTED' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'INTERRUPTED'

export interface AgentDefinitionView {
  id: string
  name: string
  version: string
  model: string
  tools: string[]
  available: boolean
  admin?: { enabled: boolean; state: string; checkedAt: string | null; timeoutMs: number }
}

export interface AgentSessionView {
  id: string
  agentId: string
  createdAt: string
}

export interface AgentStepView {
  id: string
  kind: 'MODEL' | 'TOOL'
  name: string
  state: string
  jobId: string | null
  reason?: string | null
  approval?: { state: string; expiresAt: string }
  arguments?: unknown
  result?: unknown
}

export interface AgentRunView {
  id: string
  own: boolean
  agentId: string
  agentName: string
  sessionId: string
  status: AgentStatus
  revision: number
  reason: string | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  retryOfId: string | null
  canRetry: boolean
  text: string | null
  events: { at: string; type: string }[]
  steps: AgentStepView[]
  runtimeNodeId?: string | null
  runtime: { provider: string | null; model: string | null; inputTokens: number | null; outputTokens: number | null } | null
}
