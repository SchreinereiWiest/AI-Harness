import { Plus, RefreshCw } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import type { NodeConfiguration, NodeInput } from '@ai-harness/shared'
import { api } from '../api'
import { useAuth } from '../auth/context'
import { GpuBadge, ServiceFacts } from '../components/ComputeStatus'
import { EmptyState, ErrorState, LoadingState } from '../components/States'
import { usePolling } from '../hooks/usePolling'

async function loadIntegrations(signal: AbortSignal) {
  const [configurations, statuses] = await Promise.all([api.nodeConfigurations(signal), api.compute(signal)])
  return { configurations, statuses }
}

function NodeForm({ node, busy, onSave, onCancel }: {
  node?: NodeConfiguration
  busy: boolean
  onSave: (input: NodeInput) => void
  onCancel: () => void
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const values = new FormData(event.currentTarget)
    onSave({
      name: String(values.get('name') ?? ''),
      enabled: values.has('enabled'),
      ollamaUrl: String(values.get('ollamaUrl') ?? ''),
      telemetryUrl: String(values.get('telemetryUrl') ?? '').trim() || null,
    })
  }

  return (
    <form className="panel node-panel node-form" onSubmit={submit}>
      <h2>{node ? 'Node bearbeiten' : 'Node hinzufügen'}</h2>
      <label>Anzeigename<input name="name" required maxLength={100} defaultValue={node?.name} /></label>
      <label>Ollama-Basis-URL
        <input name="ollamaUrl" type="url" required maxLength={512} defaultValue={node?.ollamaUrl}
          placeholder="https://compute.example.test/ollama" />
      </label>
      <label>Telemetrie-URL (optional)
        <input name="telemetryUrl" type="url" maxLength={512} defaultValue={node?.telemetryUrl ?? ''}
          placeholder="https://compute.example.test/gpu/metrics" />
      </label>
      <label className="checkbox-field"><input name="enabled" type="checkbox" defaultChecked={node?.enabled ?? true} /> Aktiv</label>
      <div className="action-row">
        <button className="button primary" disabled={busy}>Speichern</button>
        <button className="button secondary" type="button" disabled={busy} onClick={onCancel}>Abbrechen</button>
      </div>
    </form>
  )
}

function AdminIntegrations() {
  const { data, error, loading, refresh } = usePolling(loadIntegrations, 5000)
  const [editing, setEditing] = useState<NodeConfiguration | 'new' | null>(null)
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<{ cause: unknown }>()
  const [notice, setNotice] = useState<string>()

  async function act(operation: () => Promise<unknown>, message: string, close = false) {
    setBusy(true)
    setActionError(undefined)
    setNotice(undefined)
    try {
      await operation()
      if (close) setEditing(null)
      setNotice(message)
      refresh()
    } catch (cause) {
      setActionError({ cause })
    } finally {
      setBusy(false)
    }
  }

  const statuses = new Map(data?.statuses.map((status) => [status.id, status]))

  return (
    <>
      <div className="page-heading heading-with-action">
        <h1>Integrationen</h1>
        <button className="button primary" disabled={busy} onClick={() => setEditing('new')}>
          <Plus size={16} aria-hidden /> Node hinzufügen
        </button>
      </div>
      {error && <ErrorState error={error.cause} retry={refresh} />}
      {actionError && <ErrorState error={actionError.cause} />}
      {notice && <p className="feedback" role="status">{notice}</p>}
      {editing && <NodeForm key={editing === 'new' ? 'new' : editing.id}
        node={editing === 'new' ? undefined : editing} busy={busy}
        onCancel={() => setEditing(null)} onSave={(input) => {
          void act(() => api.saveNode(input, editing === 'new' ? undefined : editing.id), 'Node gespeichert.', true)
        }} />}
      {!data && !error && !editing && loading && <LoadingState />}
      {data?.configurations.length === 0 && !editing &&
        <EmptyState title="Keine Compute-Nodes eingerichtet">Füge eine Node hinzu, um Ollama und GPU-Telemetrie anzubinden.</EmptyState>}
      <div className="node-list">
        {data?.configurations.map((node) => {
          const status = statuses.get(node.id)
          return (
            <section className="panel node-panel" key={node.id}>
              <div className="section-title">
                <h2>{node.name}</h2>
                <span className={`status status-${node.enabled ? 'up' : 'unknown'}`}>{node.enabled ? 'Aktiv' : 'Deaktiviert'}</span>
              </div>
              <dl className="fact-grid">
                <div><dt>Ollama</dt><dd>{node.ollamaUrl}</dd></div>
                <div><dt>Telemetrie</dt><dd>{node.telemetryUrl ?? 'Nicht konfiguriert'}</dd></div>
              </dl>
              {status && <div className="service-grid">
                <ServiceFacts title="Ollama" check={status.ollama} />
                <ServiceFacts title="GPU-Exporter" check={status.telemetry} />
              </div>}
              {status && <GpuBadge state={status.gpuState} />}
              <div className="action-row">
                <button className="button secondary" disabled={busy} onClick={() => setEditing(node)}>Bearbeiten</button>
                <button className="button secondary" disabled={busy} onClick={() => {
                  const input = {
                    name: node.name, enabled: !node.enabled, ollamaUrl: node.ollamaUrl, telemetryUrl: node.telemetryUrl,
                  }
                  void act(() => api.saveNode(input, node.id), input.enabled ? 'Node aktiviert.' : 'Node deaktiviert.')
                }}>{node.enabled ? 'Deaktivieren' : 'Aktivieren'}</button>
                <button className="button secondary" disabled={busy || !node.enabled} onClick={() => {
                  void act(() => api.checkNode(node.id), 'Verbindungstest angefordert. Die Statusanzeige aktualisiert sich automatisch.')
                }}><RefreshCw size={15} aria-hidden /> Verbindung prüfen</button>
              </div>
            </section>
          )
        })}
      </div>
    </>
  )
}

export function Integrations() {
  const { session } = useAuth()
  if (session.status === 'authenticated' && session.user.role === 'ADMIN') return <AdminIntegrations />
  return (
    <>
      <div className="page-heading"><h1>Integrationen</h1></div>
      <EmptyState title="Administratorzugriff erforderlich">
        Betriebsdaten findest du unter <Link className="text-link" to="/compute">Compute</Link> und <Link className="text-link" to="/modelle">Modelle</Link>.
      </EmptyState>
    </>
  )
}
