export type Role = 'ADMIN' | 'USER'

export interface User {
  id: string
  email: string
  role: Role
}

export interface LoginInput {
  email: string
  password: string
}

export interface SessionResponse {
  user: User
}

export interface HealthResponse {
  status: 'ok'
  service: 'ai-harness'
  timestamp: string
}

export interface ReadinessResponse {
  status: 'ready' | 'unavailable'
  checks: {
    database: 'up' | 'down'
  }
}

export interface ApiErrorResponse {
  error: {
    code: string
    message: string
    requestId: string
  }
}

export type {
  BackendKind, ComputeNodeStatus, GpuReading, GpuSensors, GpuState, ModelDeployment, NodeConfiguration,
  NodeInput, NodeModels, NodeReference, ServiceCheck, ServiceState,
} from './compute.js'

export type {
  AgentMessage, AgentModelRequest, AgentToolCall, ScheduledInference, ChatMessage, InferenceModel, InferenceOption, InferenceOverview, InferenceRequest,
  JobEvent, JobKind, JobResult, JobStatus, JobUsage, JobView, ModelPolicy,
  NodeInferencePolicy, NodeInferenceStatus,
} from './inference.js'

export type { AgentDefinitionView, AgentRunView, AgentSessionView, AgentStatus, AgentStepView } from './agents.js'

export type {
  SpeechAudioRate, SpeechCapabilities, SpeechContract, SpeechErrorCode, SpeechErrorResponse, SpeechHealth,
  SpeechLanguage, SpeechLimits, SpeechSynthesisInput, SpeechTranscript, SpeechUnavailableReason, SpeechWavFormat,
} from './speech.js'

export type {
  ChatCapability, ChatMode, ChatTurn, ConversationSnapshot, ConversationSummary, Page,
  TaskCounts, TaskDetail, TaskScope, TaskStage, TaskStatus, TaskSummary, TaskType,
} from './workspace.js'
