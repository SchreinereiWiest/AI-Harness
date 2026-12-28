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

  const identity = session.status === 'authenticated' ? `${session.user.id}:${session.user.role}` : null
  useEffect(() => {
    if (!identity) return
    const controller = new AbortController()
    function expired() { setSession({ status: 'guest' }) }
    function verify() {
      void api.session(controller.signal).then(({ user }) => {
        if (!controller.signal.aborted) setSession((current) => current.status === 'authenticated' &&
          (current.user.id !== user.id || current.user.role !== user.role || current.user.email !== user.email)
          ? { status: 'authenticated', user } : current)
      }, (error: unknown) => {
        if (!controller.signal.aborted && error instanceof ApiError && error.status === 401) expired()
      })
    }
    window.addEventListener('harness-session-expired', verify)
    window.addEventListener('focus', verify)
    window.addEventListener('online', verify)
    const timer = setInterval(() => { if (!document.hidden) verify() }, 30000)
    return () => {
      controller.abort()
      clearInterval(timer)
      window.removeEventListener('focus', verify)
      window.removeEventListener('online', verify)
      window.removeEventListener('harness-session-expired', verify)
    }
  }, [identity])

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
