import { useEffect, useState } from 'react'
import { api } from '../api'
import { useAuth } from '../auth/context'
import { ErrorState, LoadingState } from '../components/States'
import { ThemeToggle } from '../components/Theme'

function AdminAccess() {
  const [state, setState] = useState<{ status: 'ok' } | { status: 'error'; error: unknown }>()
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    api.adminAccess(controller.signal).then(
      () => setState({ status: 'ok' }),
      (error: unknown) => {
        if (!controller.signal.aborted) setState({ status: 'error', error })
      },
    )
    return () => controller.abort()
  }, [attempt])

  return (
    <section className="panel settings-panel">
      <h2>Administratorzugriff</h2>
      {!state && <LoadingState />}
      {state?.status === 'ok' && <p>Die API hat deine Administratorrolle bestätigt.</p>}
      {state?.status === 'error' && <ErrorState error={state.error} retry={() => {
        setState(undefined)
        setAttempt((previous) => previous + 1)
      }} />}
    </section>
  )
}

export function Settings({ admin = false }: { admin?: boolean }) {
  const { session } = useAuth()
  if (session.status !== 'authenticated') return null

  return (
    <>
      <div className="page-heading"><h1>{admin ? 'Systemeinstellungen' : 'Einstellungen'}</h1></div>
      <section className="panel settings-panel">
        <h2>Konto</h2>
        <dl>
          <div><dt>E-Mail-Adresse</dt><dd>{session.user.email}</dd></div>
          <div><dt>Rolle</dt><dd>{session.user.role === 'ADMIN' ? 'Administrator' : 'Benutzer'}</dd></div>
        </dl>
      </section>
      {admin ? <AdminAccess /> : <section className="panel settings-panel section-title"><h2>Darstellung</h2><ThemeToggle /></section>}
    </>
  )
}
