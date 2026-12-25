import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import type { AgentRunView, AgentStatus } from '@ai-harness/shared'
import { api } from '../api'
import { usePolling } from '../hooks/usePolling'
import { formattedTime } from './computeFormatting'
import { EmptyState, ErrorState, LoadingState } from './States'

import { agentLabels } from './agentLabels'

const labels: Record<string, string> = {
  DISPATCH: 'An Runtime gesendet', DISPATCH_UNKNOWN: 'Ausführung konnte nicht bestätigt werden',
  RUNTIME_STATE_UNKNOWN: 'Runtime-Zustand unbekannt', RUNTIME_TIMEOUT: 'Zeitlimit erreicht',
  RUNTIME_ACCEPTED: 'Runtime hat den Auftrag angenommen', MODEL_QUEUED: 'Modellauftrag eingereiht',
  TOOL_APPROVAL: 'Werkzeugfreigabe angefragt', TOOL_APPROVED: 'Werkzeug freigegeben',
  TOOL_DENIED: 'Werkzeug abgelehnt', TOOL_COMPLETED: 'Werkzeug abgeschlossen',
  AGENT_RUNTIME_UNAVAILABLE: 'Runtime oder Modell-Gateway nicht verfügbar',
  AGENT_EXECUTION_UNVERIFIED: 'Modellausführung konnte nicht dem Scheduler zugeordnet werden',
  EVENT_GAP: 'Verbindungsunterbrechung im Runtime-Stream',
}
const label = (value: string) => labels[value] ?? agentLabels[value as AgentStatus] ?? value
const isActive = (status: AgentStatus) => !['SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED'].includes(status)

export function AgentRunDetails({ id, onRetry }: { id: string; onRetry: (id: string) => void }) {
  const [detail, setDetail] = useState<AgentRunView>()
  const [error, setError] = useState<{ cause: unknown }>()
  const [busy, setBusy] = useState(false)
  const retryKey = useRef<string | undefined>(undefined)
  useEffect(() => {
    const controller = new AbortController()
    let stream: EventSource | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let streaming = false
    function update(run: AgentRunView) {
      if (controller.signal.aborted) return
      setDetail((previous) => previous?.id === run.id && previous.revision > run.revision ? previous : run)
      if (!isActive(run.status)) stream?.close()
    }
    function poll() {
      void api.agentRun(id, controller.signal).then((value) => {
        update(value)
        if (!controller.signal.aborted && isActive(value.status)) {
          if (value.own && !streaming) {
            streaming = true
            stream = new EventSource(api.agentEvents(id))
            stream.addEventListener('snapshot', (event: MessageEvent<string>) => {
              update(JSON.parse(event.data) as AgentRunView)
            })
          }
          timer = setTimeout(poll, 3000)
        }
      }, (cause) => { if (!controller.signal.aborted) setError({ cause }) })
    }
    poll()
    return () => { controller.abort(); stream?.close(); clearTimeout(timer) }
  }, [id])
  async function act(work: () => Promise<AgentRunView | void>) {
    setBusy(true)
    setError(undefined)
    try {
      const row = await work()
      setDetail(row ?? await api.agentRun(id))
    } catch (cause) {
      setError({ cause })
    } finally {
      setBusy(false)
    }
  }
  if (error && !detail) return <ErrorState error={error.cause} />
  if (!detail) return <LoadingState />
  return <section className="panel node-panel">
    <div className="section-title"><h2>{detail.agentName}</h2><span className="status status-unknown">{label(detail.status)}</span></div>
    {error && <ErrorState error={error.cause} />}
    <p>{formattedTime(detail.createdAt)}{detail.finishedAt ? ' · ' + formattedTime(detail.finishedAt) : ''}</p>
    {detail.reason && <p>{label(detail.reason)}</p>}
    {detail.text && <pre className="response-panel">{detail.text}</pre>}
    {detail.steps.map((step) => <div key={step.id} className="response-panel">
      <p>{step.kind === 'MODEL' ? 'Modell' : 'Werkzeug'} · {step.name} · {label(step.state)}</p>
      {step.jobId && <Link className="text-link" to={'/aufgaben?job=' + step.jobId}>Kind-Auftrag öffnen</Link>}
      {step.arguments != null && <pre>{JSON.stringify(step.arguments, null, 2)}</pre>}
      {step.result != null && <pre>{JSON.stringify(step.result, null, 2)}</pre>}
      {detail.own && step.approval?.state === 'PENDING' && <div className="action-row">
        <button type="button" className="button primary" disabled={busy}
          onClick={() => void act(() => api.approveAgent(id, step.id, true))}>Einmal freigeben</button>
        <button type="button" className="button secondary" disabled={busy}
          onClick={() => void act(() => api.approveAgent(id, step.id, false))}>Ablehnen</button>
      </div>}
    </div>)}
    {detail.events.length > 0 && <details><summary>Verlauf</summary>
      <ol className="job-events">{detail.events.map((event, index) =>
        <li key={index}>{formattedTime(event.at)} · {label(event.type)}</li>)}</ol>
    </details>}
    <div className="action-row">
      {isActive(detail.status) && detail.status !== 'CANCEL_REQUESTED' &&
        <button type="button" className="button secondary" disabled={busy} onClick={() => void act(() => api.cancelAgent(id))}>Abbrechen</button>}
      {detail.canRetry && <button type="button" className="button secondary" disabled={busy} onClick={() => void act(async () => {
        retryKey.current ??= crypto.randomUUID()
        const next = await api.retryAgent(id, retryKey.current)
        retryKey.current = undefined
        onRetry(next.id)
        return detail
      })}>Erneut einreihen</button>}
      {detail.own && !isActive(detail.status) && <button type="button" className="button secondary" disabled={busy} onClick={() => {
        if (window.confirm('Inhalte dieses Agent-Auftrags löschen?')) void act(() => api.eraseAgent(id))
      }}>Inhalt löschen</button>}
    </div>
  </section>
}

export function AgentComposer() {
  const agents = usePolling(api.agents, 12000)
  const sessions = usePolling(api.agentSessions, 12000)
  const [selected, setSelected] = useState<AgentRunView>()
  const [prompt, setPrompt] = useState('')
  const [sessionId, selectSession] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<{ cause: unknown }>()
  const retry = useRef<{ payload: string; key: string } | undefined>(undefined)
  const agent = agents.data?.find((value) => value.available)
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!agent || busy) return
    const input = { agentId: agent.id, sessionId: sessionId || undefined, text: prompt.trim() }
    const payload = JSON.stringify(input)
    if (retry.current?.payload !== payload) retry.current = { payload, key: crypto.randomUUID() }
    setBusy(true)
    setFailure(undefined)
    try {
      const row = await api.startAgent(input, retry.current.key)
      retry.current = undefined
      setPrompt('')
      setSelected(row)
      selectSession(row.sessionId)
      sessions.refresh()
    } catch (cause) {
      setFailure({ cause })
    } finally {
      setBusy(false)
    }
  }
  return <>
    {(failure || agents.error) && <ErrorState error={failure?.cause ?? agents.error?.cause} />}
    {!agents.data && !agents.error && <LoadingState />}
    {agents.data && !agent && <EmptyState title="Kein Agent verfügbar">Runtime und Modell-Gateway müssen freigegeben sein.</EmptyState>}
    {agent && <form className="panel node-panel node-form" onSubmit={(event) => void submit(event)}>
      <h2>{agent.name}</h2>
      <label>Sitzung<select value={sessionId} onChange={(event) => selectSession(event.currentTarget.value)}>
        <option value="">Neue Sitzung</option>
        {selected && !sessions.data?.some((value) => value.id === selected.sessionId) &&
          <option value={selected.sessionId}>Aktuelle Sitzung</option>}
        {sessions.data?.filter((value) => value.agentId === agent.id).map((value) =>
          <option key={value.id} value={value.id}>{formattedTime(value.createdAt)} · {value.id.slice(0, 8)}</option>)}
      </select></label>
      <label>Anfrage<textarea value={prompt} onChange={(event) => setPrompt(event.currentTarget.value)}
        rows={4} maxLength={2048} required /></label>
      <button className="button primary" disabled={busy}>Agent starten</button>
    </form>}
    {selected && <>
      <Link to={'/aufgaben?run=' + selected.id} className="text-link">Agent-Auftrag in Aufgaben öffnen</Link>
      <AgentRunDetails key={selected.id} id={selected.id} onRetry={(id) => void api.agentRun(id).then(setSelected)} />
    </>}
  </>
}
