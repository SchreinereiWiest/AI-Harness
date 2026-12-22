import { createContext, useContext } from 'react'
import type { LoginInput, User } from '@ai-harness/shared'

export type SessionState =
  | { status: 'loading' }
  | { status: 'guest' }
  | { status: 'authenticated'; user: User }
  | { status: 'error'; error: unknown }

type Auth = {
  session: SessionState
  reload: () => void
  signIn: (input: LoginInput) => Promise<void>
  signOut: () => Promise<void>
}

export const AuthContext = createContext<Auth | null>(null)

export function useAuth() {
  const auth = useContext(AuthContext)
  if (!auth) throw new Error('AuthProvider is required.')
  return auth
}
