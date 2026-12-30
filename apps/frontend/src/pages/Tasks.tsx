import { ApprovalCard } from '../components/ApprovalCard'
import { Activity, ArrowDown, ArrowLeft, ArrowUpRight, Bot, ChevronRight, CircleCheck, Clock3, Filter, Flag, Layers3,
  Search, ShieldCheck, X, Zap } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import type { JobView, Page, TaskCounts, TaskDetail, TaskScope, TaskStage, TaskSummary } from '@ai-harness/shared'
import { api } from '../api'
import { useAuth } from '../auth/context'
import { formattedTime } from '../components/computeFormatting'
import { JobDetails } from '../components/JobDetails'
import { jobKindLabels, seconds } from '../components/inferenceLabels'
import { Markdown } from '../components/Markdown'
import { EmptyState, ErrorState, LoadingState } from '../components/States'
import { stageLabels, stageOf, statusLabel, taskReason } from '../components/taskStatus'
import { usePolling } from '../hooks/usePolling'

const bucketIcons = { waiting: Clock3, active: Activity, approval: ShieldCheck, done: CircleCheck, failed: Flag, stopped: X }
const featured: TaskStage[] = ['waiting', 'active', 'approval', 'done']
const filterKeys = ['stage', 'source', 'type', 'q', 'node', 'model', 'session', 'since', 'priority', 'sort', 'cursor']
const sourceNames = { assistant: 'Assistant', inference: 'Inferenz', agent: 'Agent' }
const validRef = /^(job|run):[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const pinLimit = 5

function sourceLinks(value: unknown) {
  if (!value || typeof value !== 'object') return []
  const result = value as { project?: unknown; projects?: unknown; tasks?: unknown; items?: unknown }
  return [result.project, result.projects, result.tasks, result.items].flatMap(items => Array.isArray(items) ? items : [items])
    .flatMap(item => {
      if (!item || typeof item !== 'object' || typeof item.url !== 'string' || typeof item.label !== 'string') return []
      const url = URL.parse(item.url)
      return url?.protocol === 'https:' && !url.username && !url.password ? [{ url: url.href, label: item.label as string }] : []
    })
}

function pinned(query: URLSearchParams) {
  const refs = ['job', 'run'].flatMap((key) => query.getAll(key).map((id) => `${key}:${id}`))
  return [...new Set([...query.getAll('pin'), ...refs].filter((ref) => validRef.test(ref)))].slice(0, pinLimit)
}

function useTaskFeed(urlQuery: string) {
  const [page, setPage] = useState<Page<TaskSummary>>()
  const [error, setError] = useState<{ cause: unknown }>()
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const close = new AbortController()
    let source: EventSource | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let reading = false
    let revision = 0

    async function read() {
      if (reading || close.signal.aborted || document.hidden) return
      reading = true
      const before = revision
      try {
        const result = await api.tasks(urlQuery, close.signal)
        if (close.signal.aborted || before !== revision) return
        setPage(result)
        setError(undefined)
      } catch (cause) {
        if (!close.signal.aborted && before === revision) setError({ cause })
      } finally { reading = false }
    }

    function update() {
      clearTimeout(timer)
      source?.close()
      if (document.hidden) return
      void read()
      function pollWhenDisconnected() {
        if (close.signal.aborted || document.hidden) return
        if (!source || source.readyState !== EventSource.OPEN) void read()
        timer = setTimeout(pollWhenDisconnected, 6500)
      }
      if ('EventSource' in window) {
        source = new EventSource(api.taskEvents(urlQuery))
        source.addEventListener('snapshot', (event: MessageEvent<string>) => {
          try {
            const snapshot = JSON.parse(event.data) as Page<TaskSummary>
            revision++
            setPage(snapshot)
            setError(undefined)
          } catch { source?.close(); void read() }
        })
        source.onerror = () => { void read() }
      }
      timer = setTimeout(pollWhenDisconnected, 6500)
    }

    update()
    document.addEventListener('visibilitychange', update)
    return () => { close.abort(); source?.close(); clearTimeout(timer); document.removeEventListener('visibilitychange', update) }
  }, [urlQuery, attempt])
  return { page, error, refresh: () => setAttempt((value) => value + 1) }
}

function countsLabel(count: number | undefined) {
  return count === undefined ? '–' : count.toLocaleString('de-DE')
}

function TaskMetrics({ counts, selected, filter }: { counts?: TaskCounts; selected: string; filter: (stage: string) => void }) {
  return <div className="task-metrics" aria-label="Aufgabenstatus">{featured.map((stage) => {
    const Icon = bucketIcons[stage]
    return <div key={stage}><button type="button" className={`metric-button task-${stage}`} aria-pressed={selected === stage}
      onClick={() => filter(selected === stage ? '' : stage)}>
      <span className="metric-title"><span className="metric-icon"><Icon size={18} aria-hidden /></span>{stageLabels[stage]}</span>
      <strong className="metric-total">{countsLabel(counts?.[stage])}</strong>
    </button></div>
  })}</div>
}

function elapsed(item: Pick<TaskSummary, 'createdAt' | 'startedAt' | 'finishedAt'>, now: number) {
  const start = Date.parse(item.startedAt ?? item.createdAt)
  const duration = (item.finishedAt ? Date.parse(item.finishedAt) : now) - start
  return seconds(duration >= 0 ? duration : null)
}

function TaskList({ urlQuery, allPins, open, onNext, onPrevious, now }: { urlQuery: string; allPins: string[];
  open: (ref: string) => void; onNext: (cursor: string) => void; onPrevious?: () => void; now: number }) {
  const { page, error, refresh } = useTaskFeed(urlQuery)
  return <section className="task-list-area" aria-label="Auftragsliste">
    {error && <ErrorState error={error.cause} retry={refresh} />}
    {!page && !error && <LoadingState />}
    {page?.items.length === 0 && <EmptyState title="Keine passenden Aufgaben">Ändere die Filter oder starte eine Anfrage im Assistant.</EmptyState>}
    {page?.items.length ? <div className="task-rows">{page.items.map((row) => {
      const ref = `${row.type}:${row.id}`
      const Icon = row.type === 'run' ? Bot : row.kind === 'EMBED' ? Layers3 : Zap
      return <button type="button" className="task-row" key={ref} aria-pressed={allPins.includes(ref)} onClick={() => open(ref)}>
        <span className={`task-row-icon task-${row.stage}`}><Icon size={21} aria-hidden /></span>
        <span className="task-row-copy"><strong>{row.title}</strong><small>{sourceNames[row.source]}
          {row.model && ` · ${row.model}`}{row.node && ` · ${row.node}`}</small>
          {row.reason && !['done', 'stopped'].includes(row.stage) && <small className="task-row-reason">{taskReason(row.reason)}</small>}
        </span>
        <span className="task-row-meta"><span className={`task-status task-${row.stage}`}><span className="task-dot" />{statusLabel(row.status, row.type)}</span>
          <small>{row.startedAt ? 'Laufzeit' : 'Wartezeit'} {elapsed(row, now)}</small></span>
        <ChevronRight className="task-row-chevron" size={17} aria-hidden />
      </button>
    })}</div> : null}
    {(onPrevious || page?.nextCursor) && <div className="task-pagination">
      {onPrevious && <button className="button secondary" type="button" onClick={onPrevious}>Vorherige Seite</button>}
      {page?.nextCursor && <button className="button secondary" type="button" onClick={() => onNext(page.nextCursor!)}>Nächste Seite</button>}
    </div>}
  </section>
}

function safeCanCancel(status: JobView['status'] | Extract<TaskDetail, { type: 'run' }>['run']['status']) {
  return ['active', 'waiting', 'approval'].includes(stageOf(status)) && status !== 'CANCEL_REQUESTED'
}

export function TaskInspector({ detail, open, scope, close, refresh, now }: { detail: TaskDetail; open: (ref: string) => void;
  scope: TaskScope; close: () => void; refresh: () => void; now: number }) {
  const view = detail.type === 'job' ? detail.job : detail.run
  const own = view.own && scope === 'own'
  const kind = detail.type
  const id = view.id
  const finished = ['done', 'failed', 'stopped'].includes(stageOf(view.status))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>()
  const actionBusy = useRef(false)
  const retryKey = useRef<string | undefined>(undefined)
  const title = detail.type === 'job' ? jobKindLabels[detail.job.kind] : detail.run.agentName
  const base = scope === 'global' ? '/admin/aufgaben' : '/aufgaben'
  const source = view.retryOfId ? `${base}?${kind}=${view.retryOfId}` : null

  async function act(work: () => Promise<unknown>) {
    if (actionBusy.current) return
    actionBusy.current = true
    setBusy(true)
    setError(undefined)
    try { await work(); refresh() } catch (cause) { setError(cause) } finally { actionBusy.current = false; setBusy(false) }
  }

  async function retry() {
    retryKey.current ??= crypto.randomUUID()
    const row = kind === 'job' ? await api.retryJob(id, retryKey.current) : await api.retryAgent(id, retryKey.current)
    retryKey.current = undefined
    open(`${kind}:${row.id}`)
  }

  return <article className="inspector-card">
    <header className="inspector-card-header"><div><h2>{title}</h2><span className={`task-status task-${stageOf(view.status)}`}>
      <span className="task-dot" />{statusLabel(view.status, kind)}</span></div>
      <button type="button" className="button icon-button" aria-label={`${title} schließen`} onClick={close}><X size={18} aria-hidden /></button>
    </header>
    {error !== undefined && <ErrorState error={error} />}
    {view.reason && <p className="inspector-reason">{taskReason(view.reason)}</p>}
    <dl className="inspector-facts">
      <div><dt>Erstellt</dt><dd>{formattedTime(view.createdAt)}</dd></div>
      <div><dt>{view.startedAt ? 'Laufzeit' : 'Wartezeit'}</dt><dd>{elapsed(view, now)}</dd></div>
      {view.startedAt && <div><dt>Wartezeit</dt><dd>{elapsed({ createdAt: view.createdAt, startedAt: null, finishedAt: view.startedAt }, now)}</dd></div>}
      {view.finishedAt && <div><dt>Beendet</dt><dd>{formattedTime(view.finishedAt)}</dd></div>}
      {detail.voice && <><div><dt>Transkription</dt><dd>{detail.voice.sttMs} ms</dd></div>
        {detail.voice.ttsMs !== null && <div><dt>Erste TTS-Phrase</dt><dd>{detail.voice.ttsMs} ms</dd></div>}</>}
      {detail.resolution && <div><dt>Profil</dt><dd>{detail.resolution.profileName} · Version {detail.resolution.profileVersion}</dd></div>}
      {detail.resolution && <div><dt>Modell / Ausgabelimit</dt><dd>{detail.resolution.model} · {detail.resolution.output} Tokens</dd></div>}
    </dl>
    <div className="inspector-links">
      {own && detail.conversationId && <Link className="text-link" to={`/assistant?chat=${detail.conversationId}`}>Chat öffnen <ArrowUpRight size={14} aria-hidden /></Link>}
      {own && kind === 'job' && !detail.conversationId && <Link className="text-link" to={`/assistant?job=${id}`}>Ausgabe öffnen</Link>}
      {own && detail.turnId && view.status === 'SUCCEEDED' && <Link className="text-link" to={'/ergebnisse/' + detail.turnId}>Ergebnis öffnen</Link>}
      {source && <Link className="text-link" to={source} onClick={(event) => { event.preventDefault(); open(`${kind}:${view.retryOfId}`) }}>Ursprung öffnen</Link>}
    </div>
    {detail.type === 'job' ? <>
      {detail.job.agentRunId && <button type="button" className="button secondary" onClick={() => open(`run:${detail.job.agentRunId}`)}>
        Übergeordneten Agent öffnen</button>}
      <details className="inspector-section"><summary>Laufzeit und Modell</summary><JobDetails job={detail.job} technical={scope === 'global'} /></details>
      <ol className="task-timeline">{detail.job.events.map((event, index) => <li key={`${event.at}-${index}`}>
        <span>{statusLabel(event.status, 'job')}{event.reason && <small>{taskReason(event.reason)}</small>}</span><time dateTime={event.at}>{formattedTime(event.at)}</time>
      </li>)}</ol>
    </> : <>
      {own && detail.run.text && <details className="inspector-section"><summary>Antwort anzeigen</summary><Markdown text={detail.run.text} /></details>}
      {scope === 'global' && detail.run.runtimeNodeId && <dl className="inspector-facts">
        <div><dt>Agent-Node</dt><dd>{detail.run.runtimeNodeId}</dd></div>
      </dl>}
      {detail.run.runtime && <dl className="inspector-facts">
        {scope === 'global' && <><div><dt>Runtime</dt><dd>{detail.run.runtime.provider ?? 'N/A'}</dd></div>
          <div><dt>Modell</dt><dd>{detail.run.runtime.model ?? 'N/A'}</dd></div></>}
        <div><dt>Eingabe-Tokens</dt><dd>{detail.run.runtime.inputTokens ?? 'N/A'}</dd></div>
        <div><dt>Ausgabe-Tokens</dt><dd>{detail.run.runtime.outputTokens ?? 'N/A'}</dd></div>
      </dl>}
      {detail.run.steps.length > 0 && <div className="inspector-section"><h3>Kindaufträge und Schritte</h3>
        <ol className="task-children">{detail.run.steps.map((step) => <li key={step.id}>
          {step.jobId ? <button className="child-task" type="button" onClick={() => open(`job:${step.jobId}`)}>
            <Layers3 size={17} aria-hidden /><span>{step.kind === 'MODEL' ? 'Modellaufruf' : step.name}<small>{taskReason(step.reason ?? step.state)}</small></span><ChevronRight size={15} aria-hidden />
          </button> : <p>{step.kind === 'TOOL' ? 'Werkzeug' : 'Modell'} · {step.name} · {taskReason(step.state)}</p>}
          {own && step.approval?.state === 'PENDING' && <ApprovalCard run={id} step={step} now={now} changed={refresh} />}
          {own && step.result != null && <details><summary>Schrittergebnis</summary>
            {sourceLinks(step.result).map(source => <p key={source.url}>
              <a className="text-link" href={source.url} target="_blank" rel="noopener noreferrer">{source.label}</a>
            </p>)}
            <pre>{JSON.stringify(step.result, null, 2)}</pre>
          </details>}
        </li>)}</ol>
      </div>}
      <ol className="task-timeline">{detail.run.events.map((event, index) => <li key={`${event.at}-${index}`}>
        <span>{taskReason(event.type)}</span><time dateTime={event.at}>{formattedTime(event.at)}</time>
      </li>)}</ol>
    </>}
    <div className="action-row inspector-actions">
      {safeCanCancel(view.status) && <button className="button secondary" type="button" disabled={busy}
        onClick={() => void act(() => kind === 'job' ? api.cancelJob(id) : api.cancelAgent(id))}>Abbrechen</button>}
      {own && view.canRetry && <button className="button secondary" type="button" disabled={busy} onClick={() => void act(retry)}>Erneut einreihen</button>}
      {own && finished && <button className="button secondary danger-text" type="button" disabled={busy} onClick={() => {
        if (window.confirm('Gespeicherte Eingaben und Ausgaben dieses Auftrags löschen?')) void act(() => kind === 'job' ? api.eraseJob(id) : api.eraseAgent(id))
      }}>Inhalt löschen</button>}
    </div>
  </article>
}

function TaskInspectors({ ids, selected, scope, open, close, select, back, now }: { ids: string[]; selected: string; scope: TaskScope;
  open: (ref: string) => void; close: (ref: string) => void; select: (ref: string) => void; back: () => void; now: number }) {
  const key = ids.join(',')
  const load = useCallback((signal: AbortSignal) => api.taskDetails(scope, key.split(','), signal), [scope, key])
  const { data, error, loading, refresh } = usePolling(load, 3500)
  const details = new Map(data?.map((row) => [`${row.type}:${row.type === 'job' ? row.job.id : row.run.id}`, row]))
  const ordered = selected ? [selected, ...ids.filter((ref) => ref !== selected)] : ids
  return <aside className="task-inspector" aria-label="Geöffnete Aufträge">
    <div className="inspector-toolbar"><h2>Geöffnete Aufträge</h2><button className="button quiet-action inspector-back" type="button" onClick={back}>
      <ArrowLeft size={16} aria-hidden /> Zur Liste</button></div>
    <div className="inspector-tabs" aria-label="Offene Aufträge">{ids.map((ref) => {
      const item = details.get(ref)
      return <button key={ref} type="button" className="button secondary" aria-pressed={selected === ref} onClick={() => select(ref)}>
        {item?.type === 'run' ? item.run.agentName : item?.type === 'job' ? jobKindLabels[item.job.kind] : ref.startsWith('job:') ? 'Inferenz' : 'Agent'}
      </button>
    })}</div>
    {error && <ErrorState error={error.cause} retry={refresh} />}
    {!data && !error && <LoadingState />}
    {data && ordered.map((ref) => {
      const detail = details.get(ref)
      return <div key={ref} className={selected === ref ? 'inspector-selected' : 'inspector-secondary'}>
        {detail ? <TaskInspector detail={detail} open={open} scope={scope} close={() => close(ref)} refresh={refresh} now={now} /> :
          <div className="inspector-card section-title">{loading ? <LoadingState /> : <p>Dieser Auftrag ist für dein Konto nicht verfügbar.</p>}<button className="button icon-button"
            type="button" aria-label="Auftrag schließen" onClick={() => close(ref)}><X size={17} aria-hidden /></button></div>}
      </div>
    })}
  </aside>
}

export function Tasks({ scope }: { scope: TaskScope }) {
  const [query, setQuery] = useSearchParams()
  const requestedSearch = query.get('q') ?? ''
  const [searchForm, setSearch] = useState({ query: requestedSearch, input: requestedSearch })
  const search = searchForm.query === requestedSearch ? searchForm.input : requestedSearch
  const { session } = useAuth()
  const widthKey = session.status === 'authenticated' ? `ai-harness.inspector.${session.user.id}.${scope}` : ''
  const [inspectorWidth, setInspectorWidth] = useState(() => {
    try {
      const saved = Number(localStorage.getItem(widthKey))
      if (saved >= 34 && saved <= 60) return saved
    } catch { /* Optional display preference. */ }
    return 43
  })
  const [now, setNow] = useState(Date.now)
  const [mobileList, setMobileList] = useState(false)
  const previous = useRef<string[]>([])
  const listTop = useRef<HTMLDivElement>(null)
  const ids = pinned(query)
  const focused = ids.includes(query.get('focus') ?? '') ? query.get('focus')! : ids.at(-1) ?? ''
  const stage = query.get('stage') ?? ''
  const params = new URLSearchParams({ scope })
  for (const key of filterKeys) { const value = query.get(key); if (value) params.set(key, value) }
  if (scope === 'own') params.delete('node')
  const urlQuery = params.toString()
  const load = useCallback((signal: AbortSignal) => api.activity(scope, signal), [scope])
  const activity = usePolling(load, 6000)
  const nodes = useCallback((signal: AbortSignal) => scope === 'global' ? api.compute(signal) : Promise.resolve([]), [scope])
  const resources = usePolling(nodes, 30000)
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 15000); return () => clearInterval(timer) }, [])

  function filter(key: string, value: string) {
    const next = new URLSearchParams(query)
    if (value) next.set(key, value)
    else next.delete(key)
    next.delete('cursor')
    previous.current = []
    setQuery(next)
  }

  function applyPins(nextPins: string[], focus: string) {
    const next = new URLSearchParams(query)
    for (const key of ['pin', 'job', 'run', 'focus']) next.delete(key)
    nextPins.forEach((value) => next.append('pin', value))
    if (focus) next.set('focus', focus)
    setQuery(next)
  }

  function open(ref: string) {
    const next = ids.includes(ref) ? ids : [...ids.slice(-(pinLimit - 1)), ref]
    applyPins(next, ref)
    setMobileList(false)
  }

  function close(ref: string) {
    const remaining = ids.filter((id) => id !== ref)
    applyPins(remaining, ref === focused ? remaining.at(-1) ?? '' : focused)
  }

  function nextPage(cursor: string, backward = false) {
    if (!backward) previous.current.push(query.get('cursor') ?? '')
    const next = new URLSearchParams(query)
    if (cursor) next.set('cursor', cursor)
    else next.delete('cursor')
    setQuery(next)
    listTop.current?.scrollIntoView({ block: 'nearest' })
  }
  const showMobileDetail = ids.length > 0 && !mobileList
  return <div className="task-center">
    <header className="task-page-header page-heading heading-with-action">
      <div><h1>{scope === 'global' ? 'Globale Aufgaben' : 'Aufgaben'}</h1></div>
      {scope === 'own' && <Link className="button primary" to="/assistant"><Zap size={17} aria-hidden /> Zum Assistant</Link>}
    </header>
    <TaskMetrics counts={activity.data} selected={stage} filter={(value) => filter('stage', value)} />
    {activity.error && <ErrorState error={activity.error.cause} retry={activity.refresh} />}
    <div className="task-list-divider" ref={listTop} />
    <div className={`tasks-layout ${ids.length ? 'with-inspector' : ''} ${showMobileDetail ? 'mobile-show-detail' : ''}`}
      style={{ gridTemplateColumns: ids.length ? `minmax(0, ${100 - inspectorWidth}fr) minmax(0, ${inspectorWidth}fr)` : undefined }}>
      <div className="task-list-pane">
        <div className="task-list-heading"><h2>Auftragsliste</h2>
          {ids.length > 0 && <button className="button secondary mobile-open-detail" type="button" onClick={() => setMobileList(false)}>{ids.length} geöffnet</button>}
          {ids.length > 0 && <label className="inspector-size" title="Detailbreite ändern">Detailbreite<input type="range" min={34} max={60}
            value={inspectorWidth} onChange={(event) => {
              const value = Number(event.target.value)
              setInspectorWidth(value)
              try { localStorage.setItem(widthKey, String(value)) } catch { /* Optional display preference. */ }
            }} /></label>}
        </div>
        <div className="task-filter-row">
          <form onSubmit={(event: FormEvent) => { event.preventDefault(); filter('q', search.trim()) }} className="workspace-search">
            <Search size={17} aria-hidden /><input type="search" value={search} maxLength={100} onChange={(event) => {
              setSearch({ query: requestedSearch, input: event.target.value }); if (!event.target.value) filter('q', '')
            }} placeholder="Aufgaben suchen" aria-label="Aufgaben suchen" />
            <button type="submit" className="button icon-button" aria-label="Suchen"><ArrowDown size={16} aria-hidden /></button>
          </form>
          <label className="task-sort"><span>Sortierung</span><select value={query.get('sort') ?? 'action'} onChange={(e) => filter('sort', e.target.value)}>
            <option value="action">Handlungsbedarf</option><option value="recent">Neueste zuerst</option><option value="priority">Priorität</option>
          </select></label>
        </div>
        <details className="task-filters"><summary><Filter size={16} aria-hidden /> Filter</summary>
          <div className="filter-fields">
            <label>Status<select value={stage} onChange={(e) => filter('stage', e.target.value)}><option value="">Alle</option>
              {Object.entries(stageLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
            <label>Quelle<select value={query.get('source') ?? ''} onChange={(e) => filter('source', e.target.value)}><option value="">Alle</option>
              {Object.entries(sourceNames).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
            <label>Typ<select value={query.get('type') ?? ''} onChange={(e) => filter('type', e.target.value)}><option value="">Alle</option>
              <option value="agents">Agent</option><option value="inference">Inferenz</option><option value="embedding">Embedding</option></select></label>
            <label>Priorität<select value={query.get('priority') ?? ''} onChange={(e) => filter('priority', e.target.value)}><option value="">Alle</option>
              <option value="INTERACTIVE">Interaktiv</option><option value="NORMAL">Normal</option></select></label>
            <label>Ab Datum<input type="date" value={query.get('since') ?? ''} onChange={(e) => filter('since', e.target.value)} /></label>
            {scope === 'global' && <>
              <label>Node<select value={query.get('node') ?? ''} onChange={(e) => filter('node', e.target.value)}><option value="">Alle</option>
                {resources.data?.map((node) => <option key={node.id} value={node.id}>{node.name}</option>)}</select></label>
              <form onSubmit={(event) => { event.preventDefault(); filter('model', String(new FormData(event.currentTarget).get('model')).trim()) }}>
                <label>Modell<input type="search" name="model" defaultValue={query.get('model') ?? ''} maxLength={100} /></label>
                <button className="button secondary" type="submit">Anwenden</button>
              </form>
            </>}
            {query.has('session') && <button className="button secondary" type="button" onClick={() => filter('session', '')}>Sitzungsfilter lösen</button>}
          </div>
        </details>
        <TaskList key={urlQuery} urlQuery={urlQuery} allPins={ids} open={open} now={now} onNext={nextPage}
          onPrevious={query.has('cursor') ? () => nextPage(previous.current.pop() ?? '', true) : undefined} />
      </div>
      {ids.length > 0 && <TaskInspectors key={scope} ids={ids} selected={focused} scope={scope} open={open} close={close}
        select={(ref) => applyPins(ids, ref)} back={() => setMobileList(true)} now={now} />}
    </div>
  </div>
}
