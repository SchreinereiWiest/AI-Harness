import { ArrowDown, ArrowDownRight, Archive, Bot, ChevronDown, CircleStop, Ellipsis, History, MessageSquare, PanelLeftClose, PanelLeftOpen, PanelRightOpen,
  Plus, Search, Send, Sparkles, Zap } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link, Navigate, useLocation, useSearchParams } from 'react-router-dom'
import type { ChatMode, ChatTurn, ConversationSnapshot, ConversationSummary, Page } from '@ai-harness/shared'
import { api, ApiError } from '../api'
import { useAuth } from '../auth/context'
import { Drawer } from '../components/Drawer'
import { CopyText, Markdown } from '../components/Markdown'
import { ErrorState, LoadingState } from '../components/States'
import { stageOf, statusLabel, taskReason, turnActive } from '../components/taskStatus'
import { useJobStream } from '../hooks/useJobStream'
import { usePolling } from '../hooks/usePolling'
import { useMedia } from '../hooks/useMedia'
import { TaskInspector } from './Tasks'

const emptyPage: Page<ConversationSummary> = { items: [], nextCursor: null }
const recentSuggestions = ['Formuliere eine kurze E-Mail', 'Hilf mir, einen Plan zu erstellen', 'Erkläre mir ein Thema']
const chatPath = (id: string) => `/assistant?chat=${id}`
type Submission = Parameters<typeof api.sendChat>[1]

function HistoryPanel({ current, update, close, onNew }: { current: string | null; update: number; close: () => void; onNew: () => void }) {
  const [items, setItems] = useState(emptyPage)
  const [query, setQuery] = useState('')
  const [archived, setArchived] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<unknown>()
  const [reload, setReload] = useState(0)
  const listRequest = useRef<AbortController | null>(null)
  const fetchPage = useCallback(async (cursor?: string) => {
    listRequest.current?.abort()
    const controller = new AbortController()
    listRequest.current = controller
    setLoading(true)
    setError(undefined)
    const params = new URLSearchParams({ q: query.trim(), archived: String(archived) })
    if (cursor) params.set('cursor', cursor)
    try {
      const page = await api.conversations(params, controller.signal)
      if (!controller.signal.aborted) setItems((previous) => cursor ? { ...page,
        items: [...previous.items, ...page.items.filter((item) => !previous.items.some((old) => old.id === item.id))] } : page)
    } catch (error) {
      if (!controller.signal.aborted) setError(error)
    } finally { if (!controller.signal.aborted) setLoading(false) }
  }, [query, archived])
  useEffect(() => {
    const debounce = setTimeout(() => void fetchPage(), 180)
    return () => { clearTimeout(debounce); listRequest.current?.abort() }
  }, [fetchPage, update, reload])
  return <div className="chat-history-inner">
    <div className="history-actions"><button className="button primary" type="button" onClick={onNew}><Plus size={18} aria-hidden /> Neuer Chat</button>
      <label className="workspace-search"><Search size={16} aria-hidden /><input type="search" value={query} maxLength={100}
        onChange={(event) => setQuery(event.target.value)} placeholder="Chats suchen" aria-label="Chats suchen" /></label></div>
    <div className="history-bar"><h2>{archived ? 'Archiv' : 'Verlauf'}</h2><button className="button icon-button" type="button"
      aria-pressed={archived} aria-label={archived ? 'Aktive Chats anzeigen' : 'Archiv anzeigen'} onClick={() => { setItems(emptyPage); setArchived(!archived) }}>
      <Archive size={16} aria-hidden /></button></div>
    <div className="history-scroll">
      {error !== undefined && <ErrorState error={error} retry={() => setReload(reload + 1)} />}
      {loading && !items.items.length && <LoadingState />}
      {!loading && !items.items.length && !error && <p className="muted history-empty">{query.trim() ? 'Keine passenden Chats.' : archived ? 'Das Archiv ist leer.' : 'Hier erscheint dein Chatverlauf.'}</p>}
      {items.items.map((item) => <Link className="history-item" key={item.id} to={chatPath(item.id)}
        aria-current={current === item.id ? 'page' : undefined} onClick={close}>
        {item.mode === 'AGENT' ? <Bot size={16} aria-hidden /> : <MessageSquare size={16} aria-hidden />}
        <span><strong>{item.title}</strong><small>{new Date(item.updatedAt).toLocaleDateString('de-DE', { day: 'numeric', month: 'short' })}</small></span>
      </Link>)}
      {items.nextCursor && <button className="button secondary" type="button" disabled={loading}
        onClick={() => void fetchPage(items.nextCursor!)}>Mehr Chats</button>}
    </div>
  </div>
}

function useOnline() {
  const [online, setOnline] = useState(navigator.onLine)
  useEffect(() => {
    const change = () => setOnline(navigator.onLine)
    window.addEventListener('online', change)
    window.addEventListener('offline', change)
    return () => { window.removeEventListener('online', change); window.removeEventListener('offline', change) }
  }, [])
  return online
}

function Welcome({ onPrompt }: { onPrompt: (text: string) => void }) {
  return <section className="chat-welcome">
    <div className="welcome-mark"><Sparkles size={29} strokeWidth={1.6} aria-hidden /></div>
    <h1>Wobei kann ich dir helfen?</h1>
    <p>Frag nach, entwirf einen Text oder plane deine nächsten Schritte.</p>
    <div className="suggestion-grid">{recentSuggestions.map((text) => <button key={text} type="button" onClick={() => onPrompt(text)}>
      {text}<ArrowDownRight size={17} aria-hidden />
    </button>)}</div>
  </section>
}

function Composer({ draft, onDraft, onSend, onCancel, disabled, busy, cancelling, online, mode, state, error }:
  { draft: string; onDraft: (value: string) => void; onSend: () => Promise<void>; onCancel?: () => void; disabled: boolean;
    busy: boolean; cancelling: boolean; online: boolean; mode: ChatMode; state?: string; error?: unknown }) {
  const max = mode === 'AGENT' ? 2048 : 8192
  const bytes = new TextEncoder().encode(draft).length
  const tooLarge = bytes > (mode === 'AGENT' ? 4096 : 16000)
  const send = !disabled && !busy && online && !tooLarge && Boolean(draft.trim())
  return <div className="composer-area">
    {error !== undefined && <ErrorState error={error} />}
    {!online && <p className="composer-hint" role="status">Offline. Der Entwurf bleibt in diesem Tab.</p>}
    {tooLarge && <p className="composer-hint" role="alert">Die Nachricht überschreitet das Limit.</p>}
    <form className="composer" onSubmit={(event: FormEvent) => { event.preventDefault(); if (send) void onSend() }}>
      <textarea value={draft} aria-label="Nachricht" placeholder="Nachricht schreiben …" maxLength={max} rows={2}
        onChange={(event) => onDraft(event.target.value)} onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault()
            if (send) void onSend()
          }
        }} />
      <div className="composer-actions"><span role="status">{busy ? 'Wird gesendet …' : state ?? 'Umschalt + Enter für Zeilenumbruch'}</span>
        {onCancel && <button className="button icon-button" type="button" disabled={cancelling || !online} onClick={onCancel}
          aria-label="Antwort abbrechen" title="Antwort abbrechen"><CircleStop size={22} aria-hidden /></button>}
        <button className="button primary composer-send" type="submit" disabled={!send} aria-label="Nachricht senden" title="Nachricht senden">
          <Send size={19} aria-hidden />
        </button>
      </div>
    </form>
  </div>
}

function Turn({ row, last, fork, inspect, act, allow }: { row: ChatTurn; last: boolean; allow: boolean; inspect: () => void;
  fork: (prompt: string) => void; act: (action: 'retry' | 'regenerate') => void }) {
  return <article className="chat-turn">
    <div className="user-message">
      <p>{row.prompt ?? 'Nachricht nicht mehr gespeichert.'}</p>
      {row.prompt && <button className="button quiet-action" type="button" onClick={() => fork(row.prompt!)}>In neuem Chat bearbeiten</button>}
    </div>
    <div className="assistant-message"><span className="message-icon" aria-hidden>{row.task.type === 'run' ? <Bot size={19} /> : <Sparkles size={19} />}</span>
      <div className="assistant-message-body">
        <div className="message-title"><strong>{row.task.type === 'run' ? 'Agent' : 'Assistant'}</strong>
          {row.originId && <span className="muted">Neue Variante</span>}</div>
        {row.answer ? <Markdown text={row.answer} /> : <p className="muted">{turnActive(row) ? statusLabel(row.status, row.task.type) :
          row.reason ? taskReason(row.reason) : 'Antwort nicht verfügbar.'}</p>}
        {row.finishReason === 'length' && <p className="message-note" role="status">Die Antwort hat das Ausgabelimit erreicht.</p>}
        <div className="message-actions">
          {row.answer && <CopyText text={row.answer} title="Antwort kopieren" />}
          <Link className={`task-link task-${stageOf(row.status)}`} to={`/aufgaben?${row.task.type}=${row.task.id}`}>
            <span className="task-dot" />{statusLabel(row.status, row.task.type)}<ArrowDownRight size={15} aria-hidden />
          </Link>
          <button type="button" className="button icon-button" aria-label="Auftragsdetails anzeigen" title="Auftragsdetails anzeigen" onClick={inspect}>
            <PanelRightOpen size={16} aria-hidden />
          </button>
          {last && row.prompt && allow && (row.status === 'SUCCEEDED' || ['FAILED', 'CANCELLED'].includes(row.status)) &&
            <button type="button" className="button quiet-action" onClick={() => act(row.status === 'SUCCEEDED' ? 'regenerate' : 'retry')}>
              {row.status === 'SUCCEEDED' ? 'Neue Antwort' : 'Erneut versuchen'}
            </button>}
        </div>
      </div>
    </div>
  </article>
}

function mergeTurns(previous: ChatTurn[], next: ChatTurn[]) {
  const turns = new Map(previous.map((turn) => [turn.id, turn]))
  for (const turn of next) if ((turns.get(turn.id)?.revision ?? -1) <= turn.revision) turns.set(turn.id, turn)
  return [...turns.values()].sort((a, b) => a.sequence - b.sequence)
}

function ChatView({ id, draft, setDraft, requestTurn, fork, update, deleted, header, busy, enabled, online, delivered, startupError }: {
  id: string; draft: string; setDraft: (value: string) => void; requestTurn: (id: string, input: Submission) => Promise<ChatTurn>;
  fork: (mode: ChatMode, id: string, prompt: string) => void; update: () => void; deleted: () => void;
  header: ReactNode; busy: boolean; enabled: ChatMode[]; online: boolean; delivered?: ChatTurn; startupError?: unknown;
}) {
  const [snapshot, setSnapshot] = useState<ConversationSnapshot>()
  const [receivedTurns, setTurns] = useState<ChatTurn[]>([])
  const turns = useMemo(() => delivered ? mergeTurns(receivedTurns, [delivered]) : receivedTurns, [delivered, receivedTurns])
  const [now, setNow] = useState(Date.now)
  const [cursor, setCursor] = useState<string | null>(null)
  const [error, setError] = useState<unknown>()
  const [loadError, setLoadError] = useState<unknown>()
  const [inspection, setInspection] = useState<string>()
  const compact = useMedia('(max-width: 1150px)')
  const readInspection = useCallback((signal: AbortSignal) => inspection ? api.taskDetails('own', [inspection], signal) : Promise.resolve([]), [inspection])
  const inspector = usePolling(readInspection, 4000)
  const inspectionRow = inspector.data?.find((row) => `${row.type}:${row.type === 'job' ? row.job.id : row.run.id}` === inspection)
  const [olderBusy, setOlderBusy] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [stick, setStick] = useState(true)
  const [pendingNew, setPendingNew] = useState(false)
  const [reload, setReload] = useState(0)
  const viewport = useRef<HTMLDivElement>(null)
  const anchor = useRef<number | null>(null)
  const controller = useRef<AbortController | null>(null)
  const initialized = useRef(false)
  const chat = snapshot?.conversation
  const latest = turns.at(-1)
  const active = latest && turnActive(latest)
  const atTail = useRef(true)

  const accept = useCallback((items: ChatTurn[]) => {
    setTurns((previous) => mergeTurns(previous, items))
    if (!atTail.current) setPendingNew(true)
  }, [])
  useEffect(() => {
    if (!inspection) return
    const timer = setInterval(() => setNow(Date.now()), 15000)
    return () => clearInterval(timer)
  }, [inspection])
  useEffect(() => {
    const request = new AbortController()
    controller.current = request
    let timer: ReturnType<typeof setTimeout>
    function load() {
      void api.conversation(id, request.signal).then((value) => {
        if (request.signal.aborted) return
        setSnapshot(value)
        setLoadError(undefined)
        if (!initialized.current) { setCursor(value.recent.nextCursor); initialized.current = true }
        setTurns((previous) => mergeTurns(previous, value.recent.items))
      }, (cause: unknown) => { if (!request.signal.aborted) setLoadError(cause) }).finally(() => {
        if (!request.signal.aborted) timer = setTimeout(load, 8500)
      })
    }
    load()
    return () => { request.abort(); clearTimeout(timer) }
  }, [id, reload])
  useEffect(() => {
    if (!active || !online || !('EventSource' in window)) return
    const stream = new EventSource(api.chatEvents(id))
    stream.addEventListener('snapshot', (event: MessageEvent<string>) => {
      try {
        const turn = JSON.parse(event.data) as ChatTurn | null
        if (!turn) return
        accept([turn])
        if (!turnActive(turn)) stream.close()
      } catch { setReload((value) => value + 1) }
    })
    return () => stream.close()
  }, [active, id, accept, online])
  useLayoutEffect(() => {
    const area = viewport.current
    if (!area) return
    if (anchor.current !== null) {
      area.scrollTop += area.scrollHeight - anchor.current
      anchor.current = null
    } else if (atTail.current) area.scrollTop = area.scrollHeight
  }, [turns])

  async function older() {
    if (!cursor || olderBusy || !controller.current) return
    setOlderBusy(true)
    try {
      const value = await api.chatTurns(id, cursor, controller.current.signal)
      if (viewport.current) anchor.current = viewport.current.scrollHeight
      setTurns((previous) => mergeTurns(previous, value.items))
      setCursor(value.nextCursor)
    } catch (cause) { setError(cause) } finally { setOlderBusy(false) }
  }

  async function send(input: Submission) {
    setError(undefined)
    try { accept([await requestTurn(id, input)]); if ('text' in input) setDraft(''); update() } catch (cause) { setError(cause) }
  }

  async function change(changes: { title?: string; archived?: boolean }) {
    setError(undefined)
    try {
      const conversation = await api.updateChat(id, changes)
      setSnapshot((previous) => previous ? { ...previous, conversation } : previous)
      update()
    } catch (cause) { setError(cause) }
  }

  async function erase() {
    if (!window.confirm('Diesen Chat und seine Inhalte löschen?')) return
    try { await api.eraseChat(id); deleted() } catch (cause) { setError(cause) }
  }

  if (!chat) return <section className="chat-main"><div className="chat-header">{header}</div>
    <div className="chat-loading">{loadError === undefined ? <LoadingState /> : <ErrorState error={loadError} retry={() => setReload(reload + 1)} />}</div></section>
  const allow = !active && !chat.archivedAt && enabled.includes(chat.mode) && online && !busy
  const closeInspection = () => setInspection(undefined)
  const taskPanel = inspectionRow ? <TaskInspector key={inspection} detail={inspectionRow} open={setInspection} close={closeInspection}
    scope="own" refresh={inspector.refresh} now={now} /> : inspector.error ? <ErrorState error={inspector.error.cause} retry={inspector.refresh} /> : <LoadingState />
  return <div className={`conversation-layout ${inspection && !compact ? 'conversation-with-inspector' : ''}`}>
  <section className="chat-main" aria-label="Chat">
    <div className="chat-header">{header}<div className="chat-heading"><h1>{chat.title}</h1>
      <span>{chat.mode === 'AGENT' ? 'Agent' : 'Schnell'}{chat.archivedAt && ' · Archiviert'}</span></div>
      <details className="context-menu"><summary className="button icon-button" aria-label="Chat-Aktionen"><Ellipsis size={23} aria-hidden /></summary>
        <div className="menu-panel">
          <button type="button" onClick={() => { const name = window.prompt('Chat umbenennen', chat.title)?.trim(); if (name) void change({ title: name.slice(0, 100) }) }}>Umbenennen</button>
          <button type="button" onClick={() => void change({ archived: !chat.archivedAt })}>{chat.archivedAt ? 'Wiederherstellen' : 'Archivieren'}</button>
          <button type="button" className="danger-text" disabled={active} onClick={() => void erase()}>Chat löschen</button>
        </div>
      </details>
    </div>
    <div className="chat-scroll" ref={viewport} tabIndex={0} aria-label="Nachrichtenverlauf" onScroll={() => {
      const area = viewport.current
      if (!area) return
      atTail.current = area.scrollHeight - area.scrollTop - area.clientHeight < 120
      setStick(atTail.current)
      if (atTail.current) setPendingNew(false)
    }}>
      <div className="chat-thread">
        {loadError !== undefined && <ErrorState error={loadError} retry={() => setReload(reload + 1)} />}
        {cursor && <button className="button secondary older-messages" type="button" disabled={olderBusy} onClick={() => void older()}>Ältere Nachrichten</button>}
        {!turns.length && !busy && <Welcome onPrompt={setDraft} />}
        {busy && draft.trim() && <div className="user-message" role="status"><p>{draft.trim()}</p><small>Wird gesendet …</small></div>}
        {turns.map((row) => <Turn key={row.id} row={row} last={row.id === latest?.id} allow={allow}
          fork={(prompt) => fork(chat.mode, id, prompt)} inspect={() => setInspection(`${row.task.type}:${row.task.id}`)} act={(action) => void send({ action, turnId: row.id })} />)}
      </div>
    </div>
    {!stick && <button className="button secondary jump-latest" type="button" onClick={() => { if (viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight }}>
      <ArrowDown size={16} aria-hidden />{pendingNew ? 'Neue Nachrichten' : 'Zur neuesten Nachricht'}</button>}
    <Composer draft={draft} onDraft={setDraft} mode={chat.mode} onSend={() => send({ text: draft.trim() })}
      online={online} busy={busy} disabled={!allow} cancelling={cancelling || latest?.status === 'CANCEL_REQUESTED'}
      state={chat.archivedAt ? 'Chat zum Fortsetzen wiederherstellen' : active && latest ? statusLabel(latest.status, latest.task.type) :
        !enabled.includes(chat.mode) ? 'Der Modus ist derzeit nicht verfügbar' : undefined}
      error={error ?? startupError} onCancel={active && latest ? () => {
        setError(undefined); setCancelling(true)
        void api.cancelTurn(id, latest.id).then(() => setReload((value) => value + 1), setError).finally(() => setCancelling(false))
      } : undefined} />
  </section>
  {inspection && !compact && <aside className="conversation-inspector" aria-label="Auftragsdetails">{taskPanel}</aside>}
  {compact && <Drawer title="Auftragsdetails" open={Boolean(inspection)} onClose={closeInspection}>{taskPanel}</Drawer>}
  </div>
}

function LegacyOutput({ job }: { job: string }) {
  const load = useCallback((signal: AbortSignal) => api.taskDetails('own', [`job:${job}`], signal), [job])
  const location = useLocation()
  const lookup = usePolling(load, 15000)
  const detail = lookup.data?.[0]
  const { result, error } = useJobStream(lookup.data && !detail?.conversationId ? job : null)
  if (detail?.conversationId) return <Navigate to={chatPath(detail.conversationId) + location.hash} replace />
  return <section className="chat-main"><div className="chat-header"><div className="chat-heading"><h1>Auftragsausgabe</h1></div></div>
    <div className="chat-scroll"><div className="chat-thread">{(lookup.error !== undefined || error !== undefined) && <ErrorState error={lookup.error?.cause ?? error} />}
      {!lookup.error && !lookup.data && <LoadingState />}
      {result?.text && <Markdown text={result.text} />}
      {result?.embeddings?.length ? <p>{result.embeddings.length} Vektor(en) · {result.embeddings[0].length} Dimensionen</p> : null}
      {result && <Link className="text-link" to={`/aufgaben?job=${job}`}>Aufgabe öffnen</Link>}
      <p><Link className="text-link" to="/assistant">Zum Assistant</Link></p>
    </div></div></section>
}

export function Assistant() {
  const [query, setQuery] = useSearchParams()
  const location = useLocation()
  const { session } = useAuth()
  const id = query.get('chat')
  const legacy = query.get('job')
  const online = useOnline()
  const { data: capabilities, error: capabilitiesError, refresh } = usePolling(api.chatCapabilities, 10000)
  const enabled = capabilities?.filter((item) => item.available).map((item) => item.mode) ?? []
  const [mode, setMode] = useState<ChatMode>(query.get('mode') === 'agent' ? 'AGENT' : 'DIRECT')
  const [drawer, setDrawer] = useState(false)
  const [showHistory, setShowHistory] = useState(true)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [historyUpdate, setHistoryUpdate] = useState(0)
  const [initialError, setInitialError] = useState<unknown>()
  const [startupError, setStartupError] = useState<{ id: string; error: unknown }>()
  const [delivered, setDelivered] = useState<Record<string, ChatTurn>>({})
  const mobile = useMedia('(max-width: 780px)')
  const [busy, setBusy] = useState<string[]>([])
  const pending = useRef(new Map<string, { encoded: string; key: string }>())
  const submitting = useRef(new Set<string>())
  const initialId = useRef<{ id: string; mode: ChatMode } | null>(null)
  const selectedRef = useRef(id)
  useEffect(() => { selectedRef.current = id }, [id])
  const draft = drafts[id ?? 'new'] ?? ''
  const draftFor = (key: string, value: string) => setDrafts((old) => ({ ...old, [key]: value }))
  const update = () => setHistoryUpdate((old) => old + 1)
  const navigate = (next: string) => setQuery({ chat: next })
  const newChat = () => { setInitialError(undefined); setQuery({}); setDrawer(false) }

  async function requestTurn(chat: string, input: Submission) {
    if (submitting.current.has(chat)) throw new ApiError(409, 'CHAT_BUSY', null)
    submitting.current.add(chat)
    setBusy((previous) => [...previous, chat])
    const encoded = JSON.stringify(input)
    const existing = pending.current.get(chat)
    const key = existing?.encoded === encoded ? existing.key : crypto.randomUUID()
    pending.current.set(chat, { encoded, key })
    try {
      const row = await api.sendChat(chat, input, key)
      pending.current.delete(chat)
      setDelivered((old) => ({ ...old, [chat]: row }))
      setStartupError((old) => old?.id === chat ? undefined : old)
      return row
    } finally {
      submitting.current.delete(chat)
      setBusy((previous) => previous.filter((item) => item !== chat))
    }
  }

  async function start() {
    if (submitting.current.has('new')) return
    submitting.current.add('new')
    setBusy((previous) => [...previous, 'new'])
    setInitialError(undefined)
    if (!initialId.current || initialId.current.mode !== mode) initialId.current = { id: crypto.randomUUID(), mode }
    let created: string | undefined
    try {
      const { id: next } = await api.createChat(initialId.current.id, mode)
      created = next
      initialId.current = null
      const text = draft.trim()
      draftFor(next, text)
      draftFor('new', '')
      update()
      if (!selectedRef.current) navigate(next)
      await requestTurn(next, { text })
      draftFor(next, '')
      update()
    } catch (cause) {
      if (created) setStartupError({ id: created, error: cause })
      else setInitialError(cause)
    } finally {
      submitting.current.delete('new')
      setBusy((previous) => previous.filter((item) => item !== 'new'))
    }
  }

  async function fork(mode: ChatMode, parent: string, prompt: string) {
    try {
      const item = await api.createChat(crypto.randomUUID(), mode, parent)
      draftFor(item.id, prompt)
      update()
      navigate(item.id)
    } catch (cause) { setInitialError(cause) }
  }

  if ((query.has('node') || query.has('model')) && session.status === 'authenticated' && session.user.role === 'ADMIN') {
    return <Navigate to={`/admin/playground${location.search}${location.hash}`} replace />
  }
  const historyButton = <button type="button" className="button icon-button history-toggle" aria-label={showHistory ? 'Chatverlauf ausblenden' : 'Chatverlauf anzeigen'}
    aria-expanded={showHistory} onClick={() => setShowHistory(!showHistory)}>{showHistory ? <PanelLeftClose size={20} aria-hidden /> : <PanelLeftOpen size={20} aria-hidden />}</button>
  const mobileHistory = <button type="button" className="button icon-button mobile-history" aria-label="Chatverlauf öffnen"
    aria-haspopup="dialog" onClick={() => setDrawer(true)}><History size={21} aria-hidden /></button>
  const header = <>{historyButton}{mobileHistory}</>
  const history = <HistoryPanel current={id} update={historyUpdate} close={() => setDrawer(false)} onNew={newChat} />
  return <div className={`chat-workspace ${showHistory ? 'history-visible' : ''}`}>
    {showHistory && !mobile && <aside className="chat-history" aria-label="Chatverlauf">{history}</aside>}
    {mobile && <Drawer title="Chatverlauf" open={drawer} onClose={() => setDrawer(false)}>{history}</Drawer>}
    {id ? <ChatView key={id} id={id} header={header} draft={draft} setDraft={(value) => draftFor(id, value)} requestTurn={requestTurn}
      fork={(...args) => void fork(...args)} update={update} deleted={() => { update(); newChat(); draftFor(id, '') }}
      busy={busy.includes(id)} enabled={enabled} online={online} delivered={delivered[id]} startupError={startupError?.id === id ? startupError.error : initialError} /> : legacy ? <LegacyOutput key={legacy} job={legacy} /> :
      <section className="chat-main" aria-label="Neuer Chat">
        <div className="chat-header">{header}<div className="chat-heading"><h2>Neuer Chat</h2></div>
          <label className="mode-control">{mode === 'AGENT' ? <Bot size={17} aria-hidden /> : <Zap size={17} aria-hidden />}
            <select aria-label="Chatmodus" value={mode} onChange={(event) => setMode(event.target.value as ChatMode)}>
              <option value="DIRECT">Schnell</option>{(mode === 'AGENT' || enabled.includes('AGENT')) && <option value="AGENT">Agent</option>}
            </select><ChevronDown size={14} aria-hidden />
          </label>
        </div>
        <div className="chat-scroll chat-empty"><Welcome onPrompt={(value) => draftFor('new', value)} /></div>
        {capabilitiesError && <ErrorState error={capabilitiesError.cause} retry={refresh} />}
        <Composer draft={draft} onDraft={(value) => draftFor('new', value)} mode={mode} onSend={start} online={online}
          busy={busy.includes('new')} cancelling={false} disabled={!enabled.includes(mode)} error={initialError}
          state={!capabilities ? 'Verfügbarkeit wird geprüft …' : !enabled.includes(mode) ? 'Der Modus ist derzeit nicht verfügbar' : undefined} />
      </section>}
  </div>
}
