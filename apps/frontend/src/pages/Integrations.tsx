import { ApplicationFeatures, Applications } from '../components/Applications'
import { Plus, RefreshCw } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import type { ModelPolicy, NodeConfiguration, NodeInput } from '@ai-harness/shared'
import { api } from '../api'
import { useAuth } from '../auth/context'
import { GpuBadge, ServiceFacts } from '../components/ComputeStatus'
import { EmptyState, ErrorState, LoadingState } from '../components/States'
import { usePolling } from '../hooks/usePolling'

async function loadIntegrations(signal: AbortSignal) {
  const [configurations, statuses, inference] = await Promise.all([api.nodeConfigurations(signal), api.compute(signal), api.inferenceOverview(signal).catch(() => undefined)])
  return { configurations, statuses, inference }
}

function NodeForm({ node, busy, onSave, onCancel }: {
  node?: NodeConfiguration
  busy: boolean
  onSave: (input: NodeInput) => void
  onCancel: () => void
}) {
  const [policyError, setPolicyError] = useState<string>()
  const policy = node?.inference
  const [managed, setManaged] = useState(policy?.residency?.mode === 'BOUNDED_TTL')
  const residency = policy?.residency?.mode === 'BOUNDED_TTL' ? policy.residency : undefined

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const values = new FormData(event.currentTarget)
    let models: ModelPolicy[]
    try {
      const parsed: unknown = JSON.parse(String(values.get('inferenceModels') ?? '[]'))
      if (!Array.isArray(parsed)) throw new Error()
      models = parsed as ModelPolicy[]
    } catch {
      setPolicyError('Die Modellrichtlinien müssen ein JSON-Array sein.')
      return
    }
    setPolicyError(undefined)
    onSave({
      name: String(values.get('name') ?? ''),
      enabled: values.has('enabled'),
      ollamaUrl: String(values.get('ollamaUrl') ?? ''),
      telemetryUrl: String(values.get('telemetryUrl') ?? '').trim() || null,
      inference: {
        url: String(values.get('inferenceUrl') ?? '').trim() || null,
        enabled: values.has('inferenceEnabled'), drain: values.has('inferenceDrain'),
        slots: Number(values.get('inferenceSlots')), reserveMiB: Number(values.get('inferenceReserve')), models,
        residency: managed ? { mode: 'BOUNDED_TTL', keepAliveSeconds: Number(values.get('keepAliveSeconds')),
          modelSlots: Number(values.get('modelSlots')) } : { mode: 'UNMANAGED' },
      },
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
      <details className="inference-parameters" open={Boolean(policy?.url) || Boolean(policyError)}>
        <summary>Inferenz und Ressourcen</summary>
        <div className="node-form">
          <label>Inferenz-Basis-URL
            <input name="inferenceUrl" type="url" maxLength={512} defaultValue={policy?.url ?? ''}
              placeholder="https://compute.example.test/inference" />
          </label>
          <label className="checkbox-field"><input name="inferenceEnabled" type="checkbox"
            defaultChecked={policy?.enabled} /> Inferenz aktivieren</label>
          <label className="checkbox-field"><input name="inferenceDrain" type="checkbox"
            defaultChecked={policy?.drain} /> Wartung (Drain)</label>
          <div className="inference-controls">
            <label>Parallele Aufträge<input name="inferenceSlots" type="number" min={1} max={8} required defaultValue={policy?.slots ?? 1} /></label>
            <label>VRAM-Reserve (MiB)<input name="inferenceReserve" type="number" min={256} max={32768} required defaultValue={policy?.reserveMiB ?? 1024} /></label>
          </div>
          <label className="checkbox-field"><input name="boundedResidency" type="checkbox" checked={managed}
            onChange={(event) => setManaged(event.currentTarget.checked)} /> Modellwechsel mit begrenzter Ollama-Verweildauer</label>
          {managed && <div className="inference-controls">
            <label>Keep-alive (Sekunden)<input name="keepAliveSeconds" type="number" min={3} max={30} required
              defaultValue={residency?.keepAliveSeconds ?? 10} /></label>
            <label>Ollama-Modellplätze<input name="modelSlots" type="number" min={1} max={8} required
              defaultValue={residency?.modelSlots ?? 1} /></label>
          </div>}
          <label>Modellrichtlinien (JSON)
            <textarea name="inferenceModels" rows={6} defaultValue={JSON.stringify(policy?.models ?? [], null, 2)}
              placeholder='[{"name":"modell:tag","kinds":["CHAT"],"maxContext":4096,"memoryMiB":5000}]' />
          </label>
          <p>Der HTTPS-Proxy und seine Secret-Referenz werden über die Betreiber-Allowlist freigegeben.</p>
          {policyError && <p role="alert">{policyError}</p>}
        </div>
      </details>
      <div className="action-row">
        <button className="button primary" disabled={busy}>Speichern</button>
        <button className="button secondary" type="button" disabled={busy} onClick={onCancel}>Abbrechen</button>
      </div>
    </form>
  )
}

function AdminIntegrations() {
  const { data: speech } = usePolling(api.voiceStatus, 12000)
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
      <Applications />
      <h2>Compute</h2>
      <AgentRuntime configure />
      {speech?.admin && <section className="panel node-panel">
        <h2>Speech Bridge</h2>
        <dl className="fact-grid">
          <div><dt>Status</dt><dd>{speech.admin.state}</dd></div>
          <div><dt>Version</dt><dd>{speech.admin.version ?? '—'}</dd></div>
          <div><dt>Discovery</dt><dd>{speech.admin.latencyMs !== null ? speech.admin.latencyMs + ' ms' : '—'}</dd></div>
          <div><dt>Transkription</dt><dd>{speech.stt ? speech.admin.sttSlots + ' Plätze' : 'Nicht verfügbar'}</dd></div>
          <div><dt>Sprachausgabe</dt><dd>{speech.tts ? speech.voice : 'Nicht verfügbar'}</dd></div>
          <div><dt>STT p50 / p95</dt><dd>{speech.admin.timings?.sttP50 ?? '—'} / {speech.admin.timings?.sttP95 ?? '—'} ms</dd></div>
          <div><dt>TTS p50 / p95</dt><dd>{speech.admin.timings?.ttsP50 ?? '—'} / {speech.admin.timings?.ttsP95 ?? '—'} ms</dd></div>
        </dl>
      </section>}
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
          const inference = data.inference?.nodes.find((entry) => entry.id === node.id)
          return (
            <section className="panel node-panel" key={node.id}>
              <div className="section-title">
                <h2>{node.name}</h2>
                <span className={`status status-${node.enabled ? 'up' : 'unknown'}`}>{node.enabled ? 'Aktiv' : 'Deaktiviert'}</span>
              </div>
              <dl className="fact-grid">
                <div><dt>Ollama</dt><dd>{node.ollamaUrl}</dd></div>
                <div><dt>Telemetrie</dt><dd>{node.telemetryUrl ?? 'Nicht konfiguriert'}</dd></div>
                <div><dt>Inferenz</dt><dd>{node.inference?.enabled ? node.inference.url : 'Deaktiviert'}</dd></div>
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
                {inference?.held && <button className="button secondary" disabled={busy || !inference.drain}
                  onClick={() => {
                    if (window.confirm('Hast du den Provider geprüft und bestätigt, dass kein Auftrag mehr läuft?')) {
                      void act(() => api.reconcileNode(node.id), 'Reservierung nach Betreiberabgleich freigegeben.')
                    }
                  }}>Reservierung abgleichen</button>}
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
      <ApplicationFeatures />
      <EmptyState title="Compute-Verwaltung">
        Betriebsdaten findest du unter <Link className="text-link" to="/compute">Compute</Link> und <Link className="text-link" to="/modelle">Modelle</Link>.
      </EmptyState>
    </>
  )
}
import { AgentRuntime } from './Agents'
