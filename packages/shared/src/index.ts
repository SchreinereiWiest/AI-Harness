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
