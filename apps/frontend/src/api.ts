import type {
  ApiErrorResponse, ApplicationIntegrations, ApplicationIntegration, ApplicationIntegrationInput, ComputeNodeStatus, HealthResponse, LoginInput, NodeConfiguration, NodeInput,
  NodeModels, ReadinessResponse, SessionResponse, InferenceOption, InferenceOverview, InferenceRequest, JobView, JobResult,
  SecuritySnapshot, ServiceIdentityView, AgentDefinitionView, AgentRunView, AgentSessionView, ChatCapability, ChatMode, ChatTurn, ConversationSnapshot,
  ConversationSummary, Page, TaskCounts, TaskDetail, TaskScope, TaskSummary,
  Artifact, ArtifactContent, AssistantOptions, AssistantProfile, ChatSubmission, Notice, SpeechTranscript, VoiceStatus, WorkspacePreferences,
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

async function audioRequest(path: string, options: RequestInit) {
  const response = await fetch('/api' + path, { credentials: 'same-origin', ...options })
  if (response.status === 401 && !options.signal?.aborted) window.dispatchEvent(new Event('harness-session-expired'))
  if (!response.ok) {
    const failure = await response.json().catch(() => undefined) as ApiErrorResponse | undefined
    throw new ApiError(response.status, failure?.error?.code ?? 'REQUEST_FAILED', response.headers.get('X-Request-Id'))
  }
  if (response.headers.get('Content-Type') !== 'audio/wav') throw new ApiError(502, 'SPEECH_INVALID_RESPONSE', null)
  return response.blob()
}

async function request<T>(
  path: string, options?: RequestInit, acceptedStatus?: number,
): Promise<T> {
  if (options?.method && options.method !== 'GET' && !navigator.onLine) throw new ApiError(503, 'OFFLINE', null)
  const response = await fetch(`/api${path}`, { credentials: 'same-origin', ...options })
  if (response.status === 401 && !options?.signal?.aborted && !path.startsWith('/auth/')) window.dispatchEvent(new Event('harness-session-expired'))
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
function payload(method: 'POST' | 'PUT' | 'PATCH', input: object, key?: string): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
    body: JSON.stringify(input) }
}

const chat = (id: string) => `/conversations/${encodeURIComponent(id)}`

export const api = {
  security: (signal?: AbortSignal, after?: string) =>
    request<SecuritySnapshot>('/security' + (after ? '?after=' + encodeURIComponent(after) : ''), { signal }),
  createService: (input: object) => request<ServiceIdentityView>('/security/services', payload('POST', input)),
  changeService: <T,>(id: string, operation: string, input: object, method: 'PUT' | 'POST' = 'POST') =>
    request<T>('/security/services/' + encodeURIComponent(id) + '/' + operation, payload(method, input)),
  changeSecurity: <T,>(path: string, input: object, method: 'PUT' | 'POST' = 'POST') =>
    request<T>('/security/' + path, payload(method, input)),
  applicationIntegrations: (signal: AbortSignal) => request<ApplicationIntegrations>('/integrations', { signal }),
  applicationFeatures: (signal: AbortSignal) => request<{ type: string; profile: string; tools: string[] }[]>('/integrations/features', { signal }),
  saveApplication: (id: string, value: ApplicationIntegrationInput) =>
    request<ApplicationIntegration>('/integrations/' + encodeURIComponent(id), payload('PUT', value)),
  testApplication: (id: string) => request<{ status: string }>('/integrations/' + encodeURIComponent(id) + '/test', { method: 'POST' }),
  assistantOptions: (signal: AbortSignal) => request<AssistantOptions>('/conversations/options', { signal }),
  profiles: (signal: AbortSignal) => request<AssistantProfile[]>('/profiles', { signal }),
  profileRevisions: (id: string, signal?: AbortSignal) => request<{ version: number; settings: Omit<AssistantProfile, 'id' | 'version' | 'enabled'> }[]>(
    '/profiles/' + encodeURIComponent(id) + '/revisions', { signal }),
  testProfile: (id: string, text: string, key: string) => request<{ id: string }>('/profiles/' + encodeURIComponent(id) + '/test', payload('POST', { text, key })),
  saveProfile: ({ id, ...value }: AssistantProfile) => request<AssistantProfile>('/profiles/' + encodeURIComponent(id), payload('PUT', value)),
  results: (turn: string, signal?: AbortSignal) => request<{ id: string; title: string; kind: string; version: number }[]>(
    '/results/turns/' + encodeURIComponent(turn), { signal }),
  resultFileCapabilities: (signal: AbortSignal) => request<{ png: boolean }>('/results/file-capabilities', { signal }),
  renderOptions: (signal: AbortSignal) => request<InferenceRequest['model'][]>('/inference/render/options', { signal }),
  resultFile: (id: string) => '/api/results/files/' + encodeURIComponent(id),
  uploadResultFile: (turn: string, id: string, title: string, hash: string, file: File) =>
    request<Artifact>('/results/turns/' + encodeURIComponent(turn) + '/files/' + encodeURIComponent(id) + '?' + new URLSearchParams({ title }),
      { method: 'POST', headers: { 'Content-Type': 'image/png', 'X-Content-Sha256': hash }, body: file }),
  result: (id: string, signal?: AbortSignal, version?: number) => request<Artifact>(
    '/results/' + encodeURIComponent(id) + (version ? '?version=' + version : ''), { signal }),
  createResult: (turn: string, result: { id: string; title: string; content: ArtifactContent }) =>
    request<Artifact>('/results/turns/' + encodeURIComponent(turn), payload('POST', result)),
  updateResult: (id: string, version: number, content: ArtifactContent) =>
    request<Artifact>('/results/' + encodeURIComponent(id), payload('PUT', { version, content })),
  eraseResult: (id: string) => request<void>('/results/' + encodeURIComponent(id), { method: 'DELETE' }),
  notices: (signal: AbortSignal) => request<Notice[]>('/notifications', { signal }),
  readNotices: (keys: string[]) => request<void>('/notifications/read', payload('POST', { keys })),
  preferences: (signal: AbortSignal) => request<WorkspacePreferences>('/notifications/preferences', { signal }),
  savePreferences: (value: WorkspacePreferences) => request<WorkspacePreferences>('/notifications/preferences', payload('PUT', value)),
  voiceStatus: (signal: AbortSignal) => request<VoiceStatus>('/voice/status', { signal }),
  transcribe: (chat: string, id: string, wave: Blob, signal: AbortSignal) => request<SpeechTranscript & { voiceId: string }>(
    '/voice/conversations/' + encodeURIComponent(chat) + '/stt/' + encodeURIComponent(id),
    { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wave, signal }),
  speechPhrases: (turn: string, signal: AbortSignal) => request<{ count: number; voice: string }>(
    '/voice/turns/' + encodeURIComponent(turn) + '/phrases', { signal }),
  speechPhrase: (turn: string, part: number, voice: string, signal: AbortSignal) => audioRequest(
    '/voice/turns/' + encodeURIComponent(turn) + '/phrases/' + part, { method: 'POST', headers: { 'X-Voice': voice }, signal }),
  chatCapabilities: (signal: AbortSignal) => request<ChatCapability[]>('/conversations/capabilities', { signal }),
  conversations: (query: URLSearchParams, signal: AbortSignal) => request<Page<ConversationSummary>>(`/conversations?${query}`, { signal }),
  conversation: (id: string, signal?: AbortSignal) => request<ConversationSnapshot>(chat(id), { signal }),
  chatTurns: (id: string, before: string, signal: AbortSignal) => request<Page<ChatTurn>>(`${chat(id)}/turns?before=${encodeURIComponent(before)}`, { signal }),
  chatEvents: (id: string) => `/api${chat(id)}/events`,
  createChat: (id: string, mode: ChatMode, forkedFromId?: string) => request<ConversationSummary>('/conversations', payload('POST', { id, mode, forkedFromId })),
  updateChat: (id: string, changes: { title?: string; archived?: boolean }) => request<ConversationSummary>(chat(id), payload('PATCH', changes)),
  eraseChat: (id: string) => request<void>(chat(id), { method: 'DELETE' }),
  sendChat: (id: string, input: ChatSubmission, key: string) =>
    request<ChatTurn>(`${chat(id)}/turns`, payload('POST', input, key)),
  cancelTurn: (id: string, turn: string) => request<void>(`${chat(id)}/turns/${encodeURIComponent(turn)}/cancel`, { method: 'POST' }),
  tasks: (query: string, signal: AbortSignal) => request<Page<TaskSummary>>(`/tasks?${query}`, { signal }),
  taskEvents: (query: string) => `/api/tasks/events?${query}`,
  activity: (scope: TaskScope, signal: AbortSignal) => request<TaskCounts>(`/tasks/counts?scope=${scope}`, { signal }),
  taskDetails: (scope: TaskScope, ids: string[], signal: AbortSignal) => request<TaskDetail[]>(
    `/tasks/details?${new URLSearchParams({ scope, ids: ids.join(',') })}`, { signal }),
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
