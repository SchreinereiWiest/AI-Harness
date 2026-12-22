import { useState, type FormEvent } from 'react'
import { Navigate, useLocation } from 'react-router-dom'
import { useAuth } from '../auth/context'
import { Brand } from '../components/Brand'
import { ErrorState, LoadingState } from '../components/States'
import { ThemeToggle } from '../components/Theme'

export function Login() {
  const { session, reload, signIn } = useAuth()
  const location = useLocation()
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<{ cause: unknown }>()
  const from = location.state?.from

  if (session.status === 'authenticated') {
    const path = typeof from === 'string' && from.startsWith('/') && !/^\/[/\\]/.test(from) ? from : '/'
    return <Navigate to={path} replace />
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    setSubmitting(true)
    setError(undefined)
    try {
      await signIn({ email: String(fields.get('email')), password: String(fields.get('password')) })
    } catch (cause) {
      setError({ cause })
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <main className="login-page">
      <div className="login-theme"><ThemeToggle /></div>
      <section className="panel login-panel" aria-labelledby="login-title">
        <Brand />
        <h1 id="login-title">Anmelden</h1>
        {session.status === 'loading' && <LoadingState label="Sitzung wird geprüft …" />}
        {session.status === 'error' && <ErrorState error={session.error} retry={reload} />}
        {session.status === 'guest' && (
          <form onSubmit={submit}>
            <label htmlFor="email">E-Mail-Adresse</label>
            <input id="email" name="email" type="email" autoComplete="username" required maxLength={254} />
            <label htmlFor="password">Passwort</label>
            <input id="password" name="password" type="password" autoComplete="current-password"
              required maxLength={128} />
            {error && <ErrorState error={error.cause} />}
            <button type="submit" className="button primary" disabled={submitting}>
              {submitting ? 'Anmeldung läuft …' : 'Anmelden'}
            </button>
          </form>
        )}
      </section>
    </main>
  )
}
