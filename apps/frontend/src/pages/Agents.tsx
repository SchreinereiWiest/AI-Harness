import { useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { usePolling } from '../hooks/usePolling'
import { EmptyState, ErrorState } from '../components/States'

export function AgentRuntime({ configure = false }: { configure?: boolean }) {
  const { data: agents, error, refresh } = usePolling(api.agents, 12000)
  const { data: runs } = usePolling(api.agentRuns, 12000)
  const [failure, setFailure] = useState<{ cause: unknown }>()
  const [busy, setBusy] = useState(false)
  async function act(work: () => Promise<unknown>) {
    setBusy(true)
    setFailure(undefined)
    try { await work(); refresh() } catch (cause) { setFailure({ cause }) } finally { setBusy(false) }
  }
  return <section className="panel node-panel">
    <div className="section-title"><h2>Agent-Runtime</h2><Link to="/admin/aufgaben?type=agents" className="text-link">Agent-Aufträge</Link></div>
    {(failure || error) && <ErrorState error={failure?.cause ?? error?.cause} />}
    {agents?.length === 0 && <EmptyState title="Kein Agent verfügbar">Agent-Aufträge werden nach der Runtime-Freigabe angezeigt.</EmptyState>}
    {agents?.map((agent) => <div key={agent.id}>
      <p>{agent.name} · {agent.available ? 'Verfügbar' : 'Gesperrt'} · {agent.version}</p>
      <p>Standardmodell {agent.model}{agent.tools.length ? ' · Werkzeuge ' + agent.tools.join(', ') : ''}</p>
      {configure && agent.admin && <>
        <p>Verbindungsstatus {agent.admin.state} · {agent.admin.checkedAt ? new Date(agent.admin.checkedAt).toLocaleString('de-DE') : 'Prüfung ausstehend'}</p>
        <form className="node-form" key={agent.name + String(agent.admin.enabled)} onSubmit={(event) => {
          event.preventDefault()
          const fields = new FormData(event.currentTarget)
          void act(() => api.saveAgent(String(fields.get('name')), fields.has('enabled')))
        }}>
          <label>Anzeigename<input name="name" defaultValue={agent.name} required maxLength={100} /></label>
          <label className="checkbox-field"><input name="enabled" type="checkbox" defaultChecked={agent.admin.enabled} /> Agent aktiv</label>
          <div className="action-row">
            <button type="submit" className="button primary" disabled={busy}>Speichern</button>
            <button type="button" className="button secondary" disabled={busy} onClick={() => void act(api.checkAgent)}>Verbindung prüfen</button>
          </div>
        </form>
      </>}
    </div>)}
    {runs && <p>{runs.filter((run) => run.status === 'QUEUED').length} eingereiht · {
      runs.filter((run) => ['RUNNING', 'WAITING_FOR_TOOL', 'WAITING_FOR_APPROVAL', 'CANCEL_REQUESTED'].includes(run.status)).length} aktiv</p>}
  </section>
}

export function Agents() {
  const { data: sessions } = usePolling(api.agentSessions, 12000)
  return <>
    <div className="page-heading heading-with-action"><h1>Agents</h1>
      <Link to="/assistant?mode=agent" className="text-link">Agent im Assistant öffnen</Link></div>
    <AgentRuntime configure />
    {Boolean(sessions?.length) && <section className="panel node-panel"><h2>Eigene Sitzungen</h2>
      <ul>{sessions?.map((session) => <li key={session.id}><Link to={'/admin/aufgaben?type=agents&session=' + session.id}
        className="text-link">{new Date(session.createdAt).toLocaleString('de-DE')} · {session.id.slice(0, 8)}</Link></li>)}</ul>
    </section>}
  </>
}
