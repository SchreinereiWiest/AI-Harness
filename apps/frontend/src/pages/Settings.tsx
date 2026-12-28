import { useEffect, useState } from 'react'
import type { WorkspacePreferences } from '@ai-harness/shared'
import { usePolling } from '../hooks/usePolling'
import { InstallApp } from '../components/InstallApp'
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

function Preferences() {
  const saved = usePolling(api.preferences, 16000)
  const options = usePolling(api.assistantOptions, 16000)
  const voice = usePolling(api.voiceStatus, 16000)
  const [draft, setDraft] = useState<WorkspacePreferences>()
  const [notice, setNotice] = useState('')
  const [failure, setFailure] = useState<unknown>()
  const value = draft ?? saved.data
  if (!value) return saved.error ? <ErrorState error={saved.error.cause} retry={saved.refresh} /> : <LoadingState />
  return <section className="panel settings-panel">
    <h2>Assistant und Mitteilungen</h2>
    <form className="node-form" onSubmit={(event) => {
      event.preventDefault(); setNotice(''); setFailure(undefined)
      void api.savePreferences(value).then(() => { setDraft(undefined); setNotice('Gespeichert'); saved.refresh() }, setFailure)
    }}>
      <label>Bevorzugtes Profil<select value={value.profileId ?? ''} onChange={(e) => setDraft({
        ...value, profileId: e.currentTarget.value || undefined,
      })}><option value="">Standard</option>{options.data?.profiles.map((item) =>
        <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <label>Bevorzugtes Ausgabelimit<input type="number" min={1} max={16384} value={value.outputTokens ?? ''}
        onChange={(e) => setDraft({ ...value, outputTokens: Number(e.currentTarget.value) || undefined })} /></label>
      {voice.data?.tts && <><label>Stimme<select value={value.voice ?? ''} onChange={(e) => setDraft({
        ...value, voice: e.currentTarget.value || undefined,
      })}><option value="">Standard</option>{voice.data.voice && <option value={voice.data.voice}>{voice.data.voice}</option>}</select></label>
      <label className="checkbox-field"><input type="checkbox" checked={Boolean(value.autoPlayback)}
        onChange={(e) => setDraft({ ...value, autoPlayback: e.currentTarget.checked })} /> Antworten im Sprachdialog vorlesen</label></>}
      {(['completed', 'failed', 'approval'] as const).map((key) => <label className="checkbox-field" key={key}>
        <input type="checkbox" checked={value[key]} onChange={(e) => setDraft({ ...value, [key]: e.currentTarget.checked })} />
        {({ completed: 'Fertige Aufgaben', failed: 'Fehler', approval: 'Offene Freigaben' })[key]}</label>)}
      <label className="checkbox-field"><input type="checkbox" checked={value.muted} onChange={(e) => setDraft({
        ...value, muted: e.currentTarget.checked,
      })} /> Mitteilungszähler ausblenden</label>
      <button className="button primary">Speichern</button>
      {notice && <p role="status">{notice}</p>}
      {failure !== undefined && <ErrorState error={failure} />}
    </form>
  </section>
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
      {admin ? <AdminAccess /> : <> <section className="panel settings-panel section-title"><h2>Darstellung</h2><ThemeToggle /></section>
        <Preferences /><InstallApp /></>}
    </>
  )
}
