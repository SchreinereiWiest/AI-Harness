import { useCallback, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import type { Artifact, ArtifactContent, InferenceRequest } from '@ai-harness/shared'
import { api } from '../api'
import { CopyText, Markdown } from '../components/Markdown'
import { ErrorState, LoadingState } from '../components/States'
import { contentText, csvCell } from '../artifactFormatting'
import { usePolling } from '../hooks/usePolling'

function download(artifact: Artifact) {
  const { content } = artifact
  const table = content.kind === 'TABLE'
  const output = table ? [content.columns, ...content.rows].map((row) => row.map(csvCell).join(',')).join('\r\n') : contentText(content)
  const url = URL.createObjectURL(new Blob([output], { type: table ? 'text/csv;charset=utf-8' : 'text/plain;charset=utf-8' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = 'harness-ergebnis.' + (table ? 'csv' : content.kind === 'MARKDOWN' || content.kind === 'DRAFT' ? 'md' : 'txt')
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function Representation({ content }: { content: ArtifactContent }) {
  if (content.kind === 'TABLE') return <div className="markdown-table" tabIndex={0}><table>
    <thead><tr>{content.columns.map((cell, index) => <th scope="col" key={index}>{cell}</th>)}</tr></thead>
    <tbody>{content.rows.map((row, index) => <tr key={index}>{row.map((cell, column) => <td key={column}>{cell}</td>)}</tr>)}</tbody>
  </table></div>
  if (content.kind === 'IMAGE') return <img src={api.resultFile(content.id)} alt="Ergebnisbild"
    style={{ display: 'block', maxWidth: '100%', height: 'auto' }} />
  if (content.kind === 'LIST') return <ul>{content.items.map((item, index) => <li key={index}>{item}</li>)}</ul>
  if (content.kind === 'CODE') return <pre tabIndex={0}><code>{content.text}</code></pre>
  return <Markdown text={content.text} />
}

function ImageJobs({ entry }: { entry: Artifact }) {
  const vision = usePolling(api.inferenceOptions, 20000)
  const renders = usePolling(api.renderOptions, 20000)
  const [prompt, setPrompt] = useState('')
  const [job, setJob] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>()
  const pending = useRef<{ key: string; input: string }>(null)
  const visionModel = vision.data?.find(option => option.available && option.policy?.vision === 'ollama-vision-v1')
  const renderModel = renders.data?.[0]
  if (!renderModel && !(entry.content.kind === 'IMAGE' && visionModel)) return null

  async function start(input: InferenceRequest) {
    const encoded = JSON.stringify(input)
    if (pending.current?.input !== encoded) pending.current = { key: crypto.randomUUID(), input: encoded }
    setBusy(true)
    setError(undefined)
    try {
      const row = await api.startJob(input, pending.current.key)
      setJob(row.id)
      pending.current = null
    } catch (cause) {
      setError(cause)
    } finally { setBusy(false) }
  }

  return <section aria-label="Lokale Bildaufträge">
    {entry.content.kind === 'IMAGE' && visionModel && <button className="button secondary" disabled={busy} onClick={() => {
      if (entry.content.kind !== 'IMAGE') return
      void start({ kind: 'VISION', contract: 'ollama-vision-v1', model: visionModel.model, routing: 'MANUAL',
        contextTokens: Math.min(4096, visionModel.policy!.maxContext), outputTokens: Math.min(512, visionModel.policy!.maxOutput ?? 2048),
        image: { id: entry.id, revision: 1, sha256: entry.content.sha256 } })
    }}>Bildmerkmale vorschlagen</button>}
    {renderModel && <details>
      <summary>Lokalen Render erstellen</summary>
      <form className="node-form" onSubmit={(event) => {
        event.preventDefault()
        const previous = pending.current && JSON.parse(pending.current.input) as InferenceRequest
        const seed = previous && previous.kind === 'RENDER' && previous.prompt === prompt ? previous.seed :
          crypto.getRandomValues(new Uint32Array(1))[0]!
        void start({ kind: 'RENDER', contract: 'comfy-text-to-image-v1', model: renderModel, routing: 'MANUAL',
          contextTokens: 512, turnId: entry.turnId, prompt, seed, size: '512x512', steps: 20 })
      }}>
        <label>Bildbeschreibung <textarea value={prompt} maxLength={1000} required onChange={event => setPrompt(event.currentTarget.value)} /></label>
        <button className="button secondary" disabled={busy || !prompt.trim()}>Render einreihen</button>
      </form>
    </details>}
    {job && <Link className="text-link" to={'/aufgaben?job=' + job}>Bildauftrag öffnen</Link>}
    {error !== undefined && <ErrorState error={error} />}
  </section>
}

export function ResultDetails({ id, onDelete }: { id: string; onDelete?: () => void }) {
  const [version, setVersion] = useState<number>()
  const load = useCallback((signal: AbortSignal) => api.result(id, signal, version), [id, version])
  const data = usePolling(load, 20000)
  const [draft, setDraft] = useState<string>()
  const [error, setError] = useState<unknown>()
  const [busy, setBusy] = useState(false)
  const [removed, setRemoved] = useState(false)
  const entry = data.data
  async function act(work: () => Promise<unknown>) {
    setError(undefined)
    setBusy(true)
    try { await work(); data.refresh() } catch (cause) { setError(cause) } finally { setBusy(false) }
  }
  if (removed) return <p role="status">Ergebnis entfernt.</p>
  if (!entry || data.error) return data.error ? <ErrorState error={data.error.cause} retry={data.refresh} /> : <LoadingState />
  return <article className="result-content">
    <h2>{entry.title}</h2>
    <div className="result-meta">
      <span>{entry.content.kind} · Version {entry.version} · {new Date(entry.createdAt).toLocaleString('de-DE')}</span>
      <Link to={'/assistant?chat=' + entry.conversationId} className="text-link">Chat</Link>
      <Link to={'/aufgaben?' + entry.task.type + '=' + entry.task.id} className="text-link">Auftrag</Link>
      <Link to={'/ergebnisse/' + id} className="text-link">Ergebnislink</Link>
    </div>
    {entry.versions.length > 1 && <label>Version <select value={version ?? ''} onChange={(e) => {
      setVersion(e.currentTarget.value ? Number(e.currentTarget.value) : undefined); setDraft(undefined)
    }}><option value="">Aktuell</option>{entry.versions.map((value) => <option key={value} value={value}>{value}</option>)}</select></label>}
    {error !== undefined && <ErrorState error={error} />}
    {draft === undefined ? <Representation content={entry.content} /> : <textarea aria-label="Entwurf" rows={10} value={draft}
      maxLength={262144} onChange={(event) => setDraft(event.currentTarget.value)} />}
    <div className="action-row">
      {entry.content.kind === 'IMAGE' ? <a className="button secondary" href={api.resultFile(id)} download="harness-ergebnis.png">Bild herunterladen</a> : <>
        <CopyText text={contentText(entry.content)} />
        <button className="button secondary" onClick={() => download(entry)}>Exportieren</button>
        <Link className="button secondary" to={'/assistant?result=' + id + '&version=' + entry.version}>Im neuen Chat verwenden</Link>
      </>}
      {draft !== undefined ? <>
        <button className="button primary" disabled={busy || !draft.trim()} onClick={() => void act(async () => {
          await api.updateResult(id, entry.version, { kind: 'DRAFT', text: draft }); setDraft(undefined)
        })}>Neue Version speichern</button>
        <button className="button secondary" onClick={() => setDraft(undefined)}>Verwerfen</button>
      </> : entry.content.kind === 'DRAFT' && version === undefined && <button className="button secondary"
        onClick={() => setDraft(contentText(entry.content))}>Entwurf bearbeiten</button>}
      <button className="button quiet-action danger-text" disabled={busy} onClick={() => {
        if (window.confirm('Dieses Ergebnis entfernen?')) void act(async () => { await api.eraseResult(id); setRemoved(true); onDelete?.() })
      }}>Ergebnis entfernen</button>
    </div>
    <ImageJobs entry={entry} />
  </article>
}

export function TurnResults({ turn, answer }: { turn: string; answer: string }) {
  const load = useCallback((signal: AbortSignal) => api.results(turn, signal), [turn])
  const results = usePolling(load, 15000)
  const files = usePolling(api.resultFileCapabilities, 30000)
  const [selected, setSelected] = useState<string>()
  const [kind, setKind] = useState<ArtifactContent['kind']>('DRAFT')
  const [input, setInput] = useState(answer)
  const [file, setFile] = useState<File>()
  const [title, setTitle] = useState('')
  const [error, setError] = useState<unknown>()
  const request = useRef<{ fingerprint: string; id: string }>(null)
  const [busy, setBusy] = useState(false)
  const visible = results.data?.find((item) => item.id === selected) ?? results.data?.[0]
  async function create() {
    setBusy(true)
    setError(undefined)
    try {
      if (kind === 'IMAGE' && file) {
        if (file.size > 4 * 1024 * 1024) throw new Error('Das Bild darf höchstens 4 MiB groß sein.')
        const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer())),
          byte => byte.toString(16).padStart(2, '0')).join('')
        const fingerprint = JSON.stringify([title, digest])
        if (request.current?.fingerprint !== fingerprint) request.current = { fingerprint, id: crypto.randomUUID() }
        const saved = await api.uploadResultFile(turn, request.current.id, title, digest, file)
        setSelected(saved.id)
        results.refresh()
        setTitle('')
        setFile(undefined)
        request.current = null
        return
      }
      if (kind === 'IMAGE') return
      let content: ArtifactContent
      if (kind === 'TABLE') {
        const [columns, ...rows] = input.trim().split('\n').map((line) => line.split('\t'))
        content = { kind, columns, rows }
      } else if (kind === 'LIST') content = { kind, items: input.split('\n').map((value) => value.trim()).filter(Boolean) }
      else content = { kind, text: input }
      const fingerprint = JSON.stringify([title, content])
      if (request.current?.fingerprint !== fingerprint) request.current = { fingerprint, id: crypto.randomUUID() }
      const saved = await api.createResult(turn, { id: request.current.id, title, content })
      setSelected(saved.id)
      results.refresh()
      setTitle('')
      request.current = null
    } catch (cause) { setError(cause) } finally { setBusy(false) }
  }
  return <div className="result-content">
    {results.error && <ErrorState error={results.error.cause} retry={results.refresh} />}
    {results.data && results.data.length > 1 && <label>Ergebnis <select value={visible?.id} onChange={(e) => setSelected(e.currentTarget.value)}>
      {results.data.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
    </select></label>}
    {visible ? <ResultDetails key={visible.id} id={visible.id} onDelete={results.refresh} /> : !results.data && !results.error ? <LoadingState /> : null}
    <details className="result-create"><summary>Ergebnisvariante hinzufügen</summary>
      <form className="node-form" onSubmit={(event) => { event.preventDefault(); void create() }}>
        <label>Titel <input value={title} onChange={(e) => setTitle(e.currentTarget.value)} required maxLength={100} /></label>
        <label>Typ <select value={kind} onChange={(e) => setKind(e.currentTarget.value as ArtifactContent['kind'])}>
          <option value="DRAFT">Entwurf</option><option value="MARKDOWN">Markdown</option><option value="CODE">Code</option>
          {files.data?.png && <option value="IMAGE">PNG-Bild</option>}<option value="LIST">Liste (eine Zeile pro Eintrag)</option><option value="TABLE">Tabelle (Tabulator zwischen Spalten)</option>
        </select></label>
        {kind === 'IMAGE' ? <label>PNG-Datei <input required type="file" accept="image/png" onChange={event => setFile(event.currentTarget.files?.[0])} /></label>
          : <label>Inhalt <textarea value={input} rows={6} onChange={(e) => setInput(e.currentTarget.value)} required /></label>}
        {error !== undefined && <ErrorState error={error} />}
        <button className="button primary" disabled={busy || !title.trim() || (kind === 'IMAGE' ? !file : !input.trim())}>Speichern</button>
      </form>
    </details>
  </div>
}

export function Results() {
  const { id } = useParams()
  return <section className="panel settings-panel">{id && <ResultDetails key={id} id={id} />}</section>
}
