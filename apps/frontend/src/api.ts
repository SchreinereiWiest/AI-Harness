import type {
  ApiErrorResponse, ComputeNodeStatus, HealthResponse, LoginInput, NodeConfiguration, NodeInput,
  NodeModels, ReadinessResponse, SessionResponse, InferenceOption, InferenceOverview, InferenceRequest, JobView, JobResult,
  AgentDefinitionView, AgentRunView, AgentSessionView,
} from '@ai-harness/shared'

export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly requestId: string | null

  constructor(status: number, code: string, requestId: string | null) {
    super(code)
    this.status = status
    this.code = code
    this.requestId = requestId
  }
}

async function request<T>(
  path: string, options?: RequestInit, acceptedStatus?: number,
): Promise<T> {
  const response = await fetch(`/api${path}`, { credentials: 'same-origin', ...options })
  if (response.status === 204) return undefined as T

  const requestId = response.headers.get('X-Request-Id')
  const json = response.headers.get('Content-Type')?.startsWith('application/json')
    ? await response.json() as T | ApiErrorResponse
    : undefined

  if ((!response.ok && response.status !== acceptedStatus) || json === undefined) {
    const failure = json as ApiErrorResponse | undefined
    throw new ApiError(
      response.status, failure?.error?.code ?? 'REQUEST_FAILED', failure?.error?.requestId ?? requestId,
    )
  }
  return json as T
}

const inferenceJob = (id: string) => `/inference/jobs/${encodeURIComponent(id)}`
const run = (id: string) => `/agents/runs/${encodeURIComponent(id)}`
function payload(method: 'POST' | 'PUT', input: object, key?: string): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
    body: JSON.stringify(input) }
}

export const api = {
  agents: (signal: AbortSignal) => request<AgentDefinitionView[]>('/agents/definitions', { signal }),
  agentSessions: (signal: AbortSignal) => request<AgentSessionView[]>('/agents/sessions', { signal }),
  agentRuns: (signal: AbortSignal) => request<AgentRunView[]>('/agents/runs', { signal }),
  agentRun: (id: string, signal?: AbortSignal) => request<AgentRunView>(run(id), { signal }),
  agentEvents: (id: string) => '/api' + run(id) + '/events',
  checkAgent: () => request<AgentDefinitionView[]>('/agents/check', { method: 'POST' }),
  saveAgent: (name: string, enabled: boolean) => request<AgentDefinitionView[]>('/agents/definition', payload('PUT', { name, enabled })),
  startAgent: (input: { agentId: string; sessionId?: string; text: string }, key: string) =>
    request<AgentRunView>('/agents/runs', payload('POST', input, key)),
  cancelAgent: (id: string) => request<AgentRunView>(run(id) + '/cancel', { method: 'POST' }),
  retryAgent: (id: string, key: string) => request<AgentRunView>(run(id) + '/retry', payload('POST', {}, key)),
  eraseAgent: (id: string) => request<void>(run(id) + '/content', { method: 'DELETE' }),
  approveAgent: (id: string, step: string, accept: boolean) =>
    request<AgentRunView>(run(id) + '/approvals/' + encodeURIComponent(step), payload('POST', { accept })),
  inferenceOptions: (signal: AbortSignal) => request<InferenceOption[]>('/inference/options', { signal }),
  inferenceOverview: (signal: AbortSignal) => request<InferenceOverview>('/inference/overview', { signal }),
  inferenceJobs: (signal: AbortSignal) => request<JobView[]>('/inference/jobs', { signal }),
  job: (id: string, signal?: AbortSignal) => request<JobView>(inferenceJob(id), { signal }),
  jobResult: (id: string, signal?: AbortSignal) => request<JobResult>(`${inferenceJob(id)}/result`, { signal }),
  jobStream: (id: string) => `/api${inferenceJob(id)}/events`,
  startJob: (input: InferenceRequest, key: string) => request<JobView>('/inference/jobs', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify(input),
  }),
  cancelJob: (id: string) => request<JobView>(`${inferenceJob(id)}/cancel`, { method: 'POST' }),
  retryJob: (id: string, key: string) => request<JobView>(`${inferenceJob(id)}/retry`, {
    method: 'POST', headers: { 'Idempotency-Key': key },
  }),
  eraseJob: (id: string) => request<void>(`${inferenceJob(id)}/result`, { method: 'DELETE' }),
  reconcileNode: (id: string) => request<void>(`/inference/nodes/${encodeURIComponent(id)}/reconcile`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirmedIdle: true }),
  }),
  health: (signal: AbortSignal) => request<HealthResponse>('/health', { signal }),
  readiness: (signal: AbortSignal) => request<ReadinessResponse>('/ready', { signal }, 503),
  session: (signal?: AbortSignal) => request<SessionResponse>('/auth/session', { signal }),
  signIn: (input: LoginInput) => request<SessionResponse>('/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  }),
  signOut: () => request<void>('/auth/logout', { method: 'POST' }),
  adminAccess: (signal: AbortSignal) => request<SessionResponse>('/admin/access', { signal }),
  compute: (signal: AbortSignal) => request<ComputeNodeStatus[]>('/compute/nodes', { signal }),
  models: (signal: AbortSignal) => request<NodeModels[]>('/models', { signal }),
  nodeConfigurations: (signal: AbortSignal) => request<NodeConfiguration[]>('/compute/nodes/configuration', { signal }),
  saveNode: (input: NodeInput, id?: string) => request<NodeConfiguration>(
    id ? `/compute/nodes/${encodeURIComponent(id)}` : '/compute/nodes',
    {
      method: id ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
  ),
  checkNode: (id: string) => request<ComputeNodeStatus>(`/compute/nodes/${encodeURIComponent(id)}/check`, { method: 'POST' }),
}
