import type {
  ApiErrorResponse, ComputeNodeStatus, HealthResponse, LoginInput, NodeConfiguration, NodeInput,
  NodeModels, ReadinessResponse, SessionResponse,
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

export const api = {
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
