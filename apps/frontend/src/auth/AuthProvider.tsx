import { useEffect, useState, type ReactNode } from 'react'
import type { LoginInput } from '@ai-harness/shared'
import { api, ApiError } from '../api'
import { AuthContext, type SessionState } from './context'

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<SessionState>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    api.session(controller.signal).then(
      ({ user }) => setSession({ status: 'authenticated', user }),
      (error: unknown) => {
        if (controller.signal.aborted) return
        setSession(error instanceof ApiError && error.status === 401
          ? { status: 'guest' }
          : { status: 'error', error })
      },
    )
    return () => controller.abort()
  }, [attempt])

  function reload() {
    setSession({ status: 'loading' })
    setAttempt((previous) => previous + 1)
  }

  async function signIn(input: LoginInput) {
    const { user } = await api.signIn(input)
    setSession({ status: 'authenticated', user })
  }

  async function signOut() {
    await api.signOut()
    setSession({ status: 'guest' })
  }

  return <AuthContext.Provider value={{ session, reload, signIn, signOut }}>{children}</AuthContext.Provider>
}
