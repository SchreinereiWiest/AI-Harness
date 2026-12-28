import { useCallback, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import type { Artifact, ArtifactContent } from '@ai-harness/shared'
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
  if (content.kind === 'LIST') return <ul>{content.items.map((item, index) => <li key={index}>{item}</li>)}</ul>
  if (content.kind === 'CODE') return <pre tabIndex={0}><code>{content.text}</code></pre>
  return <Markdown text={content.text} />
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
      <CopyText text={contentText(entry.content)} />
      <button className="button secondary" onClick={() => download(entry)}>Exportieren</button>
      <Link className="button secondary" to={'/assistant?result=' + id + '&version=' + entry.version}>Im neuen Chat verwenden</Link>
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
  </article>
}

export function TurnResults({ turn, answer }: { turn: string; answer: string }) {
  const load = useCallback((signal: AbortSignal) => api.results(turn, signal), [turn])
  const results = usePolling(load, 15000)
  const [selected, setSelected] = useState<string>()
  const [kind, setKind] = useState<ArtifactContent['kind']>('DRAFT')
  const [input, setInput] = useState(answer)
  const [title, setTitle] = useState('')
  const [error, setError] = useState<unknown>()
  const request = useRef<{ fingerprint: string; id: string }>(null)
  const [busy, setBusy] = useState(false)
  const visible = results.data?.find((item) => item.id === selected) ?? results.data?.[0]
  async function create() {
    setBusy(true)
    setError(undefined)
    try {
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
          <option value="LIST">Liste (eine Zeile pro Eintrag)</option><option value="TABLE">Tabelle (Tabulator zwischen Spalten)</option>
        </select></label>
        <label>Inhalt <textarea value={input} rows={6} onChange={(e) => setInput(e.currentTarget.value)} required /></label>
        {error !== undefined && <ErrorState error={error} />}
        <button className="button primary" disabled={busy || !title.trim() || !input.trim()}>Speichern</button>
      </form>
    </details>
  </div>
}

export function Results() {
  const { id } = useParams()
  return <section className="panel settings-panel">{id && <ResultDetails key={id} id={id} />}</section>
}
