import { useRef, useState, type FormEvent } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import type { ChatMessage, InferenceOption, InferenceRequest, JobKind } from '@ai-harness/shared'
import { api } from '../api'
import { useAuth } from '../auth/context'
import { JobDetails } from '../components/JobDetails'
import { bytes, formattedTime, quantity } from '../components/computeFormatting'
import { reasonText } from '../components/inferenceLabels'
import { EmptyState, ErrorState, LoadingState } from '../components/States'
import { activeJob, useJobStream } from '../hooks/useJobStream'
import { usePolling } from '../hooks/usePolling'
import { AgentComposer } from '../components/AgentRuns'

function optionKey(option: InferenceOption) {
  return JSON.stringify(option.model)
}

export function Assistant() {
  const [query] = useSearchParams()
  return <>
    <div className="action-row">
      <Link to="/assistant" className="text-link">Direkte Inferenz</Link>
      <Link to="/assistant?mode=agent" className="text-link">Agent</Link>
    </div>
    {query.get('mode') === 'agent' ? <><div className="page-heading"><h1>Assistant</h1></div><AgentComposer /></> : <DirectAssistant />}
  </>
}

function DirectAssistant() {
  const { session } = useAuth()
  const admin = session.status === 'authenticated' && session.user.role === 'ADMIN'
  const [query, setQuery] = useSearchParams()
  const jobId = query.get('job')
  const { result, error: resultError } = useJobStream(jobId)
  const { data: options, error: optionsError, refresh } = usePolling(api.inferenceOptions, 8000)
  const { data: resources } = usePolling(api.inferenceOverview, 5000)
  const [kind, setKind] = useState<JobKind>('CHAT')
  const [choice, setChoice] = useState('')
  const [mode, setMode] = useState<'AUTO' | 'MANUAL'>('MANUAL')
  const [prompt, setPrompt] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ cause: unknown }>()
  const [keepHistory, setKeepHistory] = useState(true)
  const history = useRef<{ ref: string; messages: ChatMessage[]; jobId: string }>(null)
  const pending = useRef<{ input: string; key: string }>(null)
  const submitting = useRef(false)
  const models = options ?? []
  const candidates = models.filter((option) => option.policy?.kinds.includes(kind))
  const candidateKeys = new Set(candidates.map(optionKey))
  const selected = candidates.find((option) => optionKey(option) === choice) ??
    candidates.find((option) => option.model.nodeId === query.get('node') && option.model.name === query.get('model')) ??
    candidates[0]
  const current = result?.job
  const working = current && activeJob(current.status)
  const node = resources?.nodes.find((entry) => entry.id === current?.assignedNodeId)

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selected || !prompt.trim() || working || submitting.current) return
    const values = new FormData(event.currentTarget)
    const selection = {
      model: selected.model,
      routing: mode,
      contextTokens: Number(values.get('context')),
    }
    const previous = history.current
    const carry = keepHistory && previous?.ref === optionKey(selected) && previous.jobId === current?.id &&
      current?.status === 'SUCCEEDED' && result?.text
      ? [...previous.messages, { role: 'assistant' as const, content: result.text }].slice(-20)
      : []
    const input: InferenceRequest = kind === 'CHAT' ? {
      ...selection, kind, messages: [...carry, { role: 'user', content: prompt.trim() }],
      outputTokens: Number(values.get('output')),
      ...(values.get('temperature') ? { temperature: Number(values.get('temperature')) } : {}),
      ...(values.has('thinking') ? { thinking: true } : {}),
    } : { ...selection, kind, input: prompt.split('\n').map((line) => line.trim()).filter(Boolean) }
    const representation = JSON.stringify(input)
    if (pending.current?.input !== representation) pending.current = { input: representation, key: crypto.randomUUID() }
    submitting.current = true
    setBusy(true)
    setError(undefined)
    try {
      const job = await api.startJob(input, pending.current.key)
      pending.current = null
      history.current = input.kind === 'CHAT'
        ? { ref: optionKey(selected), messages: input.messages, jobId: job.id } : null
      setQuery({ job: job.id }, { replace: true })
      setPrompt('')
    } catch (cause) {
      setError({ cause })
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  return (
    <>
      <div className="page-heading heading-with-action">
        <h1>Assistant</h1>
        <Link className="text-link" to="/aufgaben">Aufgaben öffnen</Link>
      </div>
      {optionsError && <ErrorState error={optionsError.cause} retry={refresh} />}
      {!options && !optionsError && <LoadingState />}
      {options?.length === 0 && <EmptyState title="Keine Modelle im Inventar">
        Prüfe den Modellbestand und den Node-Status unter <Link className="text-link" to="/modelle">Modelle</Link>.
      </EmptyState>}
      {models.length > 0 && candidates.length === 0 && <EmptyState title="Für diesen Aufgabentyp fehlt eine Inferenzfreigabe">
        Die Modelle aus dem Inventar stehen in der Auswahl. Aufträge brauchen einen separaten HTTPS-Inferenzendpunkt
        und eine Modellrichtlinie für Chat oder Embeddings.
        {admin && <> <Link className="text-link" to="/integrationen">In Integrationen prüfen</Link>.</>}
      </EmptyState>}
      <form className="panel node-panel node-form" onSubmit={(event) => void send(event)}>
        <div className="inference-controls">
          <label>Aufgabentyp
            <select value={kind} onChange={(event) => setKind(event.currentTarget.value as JobKind)}>
              <option value="CHAT">Chat</option><option value="EMBED">Embedding</option>
            </select>
          </label>
          <label>Routing
            <select value={mode} onChange={(event) => setMode(event.currentTarget.value as 'AUTO' | 'MANUAL')}>
              <option value="MANUAL">Ausgewählte Node</option><option value="AUTO">Automatisch</option>
            </select>
          </label>
          <label>{mode === 'AUTO' ? 'Modellreferenz' : 'Modell und Node'}
            <select value={selected ? optionKey(selected) : ''} onChange={(event) => setChoice(event.currentTarget.value)}>
              {!selected && <option value="">{models.length ? 'Modelle ohne passende Freigabe' : 'Keine Modelle im Inventar'}</option>}
              {models.map((option) => {
                const key = optionKey(option)
                const eligible = candidateKeys.has(key)
                const reason = option.policy && !option.policy.kinds.includes(kind)
                  ? 'Aufgabentyp nicht freigegeben'
                  : reasonText(option.reason) ?? 'Modellrichtlinie fehlt.'
                return <option key={key} value={key} disabled={!eligible}>
                  {option.model.name} · {option.nodeName}{eligible ? '' : ` · ${reason}`}
                </option>
              })}
            </select>
          </label>
        </div>
        {selected?.reason && <p>{reasonText(selected.reason)}</p>}
        {selected && (
          <details className="inference-parameters" key={optionKey(selected) + kind}>
            <summary>Parameter</summary>
            <div className="inference-controls">
              <label>Kontextlimit (Tokens)<input type="number" name="context" min={512} max={selected.policy?.maxContext}
                defaultValue={Math.min(4096, selected.policy?.maxContext ?? 4096)} required /></label>
              {kind === 'CHAT' && <>
                <label>Ausgabelimit (Tokens)<input type="number" name="output" min={1} max={2048} defaultValue={256} required /></label>
                <label>Temperatur<input type="number" name="temperature" min={0} max={2} step={0.05} placeholder="Standard des Modells" /></label>
                {selected.policy?.thinking && <label className="checkbox-field">
                  <input type="checkbox" name="thinking" /> Thinking aktivieren
                </label>}
                <label className="checkbox-field"><input type="checkbox" checked={keepHistory}
                  onChange={(event) => setKeepHistory(event.currentTarget.checked)} /> Verlauf aus diesem Tab mitsenden</label>
              </>}
            </div>
          </details>
        )}
        {resultError !== undefined && <ErrorState error={resultError} />}
        {error && <ErrorState error={error.cause} />}
        <label>{kind === 'CHAT' ? 'Nachricht' : 'Texte für Embeddings, einer pro Zeile'}
          <textarea value={prompt} onChange={(event) => setPrompt(event.currentTarget.value)} maxLength={8192} rows={4} required />
        </label>
        <div className="action-row">
          <button className="button primary" disabled={!selected || !prompt.trim() || busy || working || (jobId !== null && !current)}>
            Auftrag senden
          </button>
          {working && <button className="button secondary" type="button" disabled={current.status === 'CANCEL_REQUESTED'}
            onClick={() => { void api.cancelJob(current.id).catch((cause) => setError({ cause })) }}>Abbrechen</button>}
          {jobId && <button className="button secondary" type="button" onClick={() => {
            history.current = null
            setQuery({}, { replace: true })
          }}>Neuer Auftrag</button>}
        </div>
      </form>
      {jobId && !current && resultError === undefined && <LoadingState />}
      {result && <>
        <section className="panel node-panel response-panel">
          <h2>{current?.kind === 'EMBED' ? 'Embedding-Ergebnis' : 'Antwort'}</h2>
          {result.text && <div className="inference-output" aria-live="polite">{result.text}</div>}
          {!!result.embeddings?.length && <p>{result.embeddings.length} Vektor(en) mit {result.embeddings[0].length} Dimensionen.
            Vorschau {result.embeddings[0].slice(0, 5).map((value) => value.toPrecision(4)).join(', ')}.</p>}
          {!result.text && !result.embeddings?.length && <p>{working ? 'Warte auf die Ausgabe …' : 'Für diesen Auftrag ist keine Ausgabe verfügbar.'}</p>}
        </section>
        <JobDetails job={result.job} />
        {node && <section className="panel node-panel response-panel">
          <h2>Aktuelle GPU-Werte auf {node.name}</h2>
          <p>Gesamtauslastung der GPUs einschließlich externer Aufträge.</p>
          {node.gpus.map((gpu) => <p key={gpu.uuid}>
            {gpu.name ?? gpu.uuid} · {quantity(gpu.utilizationPercent, '%')} · {bytes(gpu.memoryUsedBytes)} / {bytes(gpu.memoryTotalBytes)} · {quantity(gpu.coreTemperatureC, '°C')} · {quantity(gpu.powerWatts, 'W')} · {formattedTime(gpu.measuredAt)}{gpu.stale ? ' · Veraltet' : ''}
          </p>)}
        </section>}
      </>}
    </>
  )
}
