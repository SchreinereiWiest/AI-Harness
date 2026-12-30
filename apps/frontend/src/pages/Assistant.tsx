import { ArrowDown, ArrowDownRight, Archive, Bot, CircleStop, Ellipsis, History, MessageSquare, PanelLeftClose, PanelLeftOpen, PanelRightOpen,
  FileText, Mic, Plus, Search, Send, Sparkles, Volume2 } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link, Navigate, useLocation, useSearchParams, type To } from 'react-router-dom'
import type { AssistantMode, AssistantOptions, AssistantSelection, ChatMode, ChatTurn, VoiceStatus, WorkspacePreferences, ConversationSnapshot, ConversationSummary, Page } from '@ai-harness/shared'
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
import { ApprovalCard } from '../components/ApprovalCard'
import { TurnResults } from './Results'
import { useVoice } from '../hooks/useVoice'
import { isConversationTab, workspaceTabLink } from '../navigation'

const emptyPage: Page<ConversationSummary> = { items: [], nextCursor: null }
const resolutionLabels = {
  SELECTED: '', QUICK_QUESTION: 'Kurze Frage', COMPLEX_ANALYSIS: 'Vergleich oder Analyse', MULTI_STEP: 'Mehrere Schritte', APPLICATION_INTENT: 'Anwendungsprofil aus der Anfrage gewählt',
} as const
const recentSuggestions = ['Formuliere eine kurze E-Mail', 'Hilf mir, einen Plan zu erstellen', 'Erkläre mir ein Thema']
const chatPath = (id: string) => `/assistant?chat=${id}`
type Submission = Parameters<typeof api.sendChat>[1]

function HistoryPanel({ current, update, close, onNew, voiceMode }: {
  current: string | null; update: number; close: () => void; onNew: () => void; voiceMode: boolean;
}) {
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
    <div className="history-actions"><button className="button primary" type="button" onClick={onNew}><Plus size={18} aria-hidden />
      {voiceMode ? 'Neuer Sprachdialog' : 'Neuer Chat'}</button>
      <label className="workspace-search"><Search size={16} aria-hidden /><input type="search" value={query} maxLength={100}
        onChange={(event) => setQuery(event.target.value)} placeholder="Chats suchen" aria-label="Chats suchen" /></label></div>
    <div className="history-bar"><h2>{archived ? 'Archiv' : 'Verlauf'}</h2><button className="button icon-button" type="button"
      aria-pressed={archived} aria-label={archived ? 'Aktive Chats anzeigen' : 'Archiv anzeigen'} onClick={() => { setItems(emptyPage); setArchived(!archived) }}>
      <Archive size={16} aria-hidden /></button></div>
    <div className="history-scroll">
      {error !== undefined && <ErrorState error={error} retry={() => setReload(reload + 1)} />}
      {loading && !items.items.length && <LoadingState />}
      {!loading && !items.items.length && !error && <p className="muted history-empty">{query.trim() ? 'Keine passenden Chats.' : archived ? 'Das Archiv ist leer.' : 'Hier erscheint dein Chatverlauf.'}</p>}
      {items.items.map((item) => <Link className="history-item" key={item.id} to={{ search: new URLSearchParams({ chat: item.id }).toString() }}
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

function ModeControls({ selection, options, change }: { selection: AssistantSelection; options?: AssistantOptions;
  change: (value: AssistantSelection) => void }) {
  const profile = options?.profiles.find((item) => item.id === selection.profileId)
  const offered = options?.modes.filter((item) => item.available &&
    (item.mode === 'AUTO' || !profile || profile.modes.includes(item.mode))) ?? []
  const models = options?.models.filter((item) => !profile?.models.length || profile.models.some((model) =>
    model.nodeId === item.model.nodeId && model.name === item.model.name && model.digest === item.model.digest)) ?? []
  return <div className="assistant-controls">
    <select aria-label="Chatmodus" value={selection.mode} onChange={(e) => change({ ...selection, mode: e.currentTarget.value as AssistantMode,
      model: undefined, outputTokens: undefined })}>
      {offered.map((item) => <option key={item.mode} value={item.mode}>{item.label}</option>)}
    </select>
    <select aria-label="Assistant-Profil" value={selection.profileId ?? ''} onChange={(e) => change({
      ...selection, profileId: e.currentTarget.value || undefined, mode: 'AUTO', model: undefined, outputTokens: undefined })}>
      <option value="">Automatische Profilwahl</option>
      {options?.profiles.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
    </select>
    <details className="context-menu assistant-parameters"><summary className="button quiet-action">Parameter</summary>
      <div className="menu-panel node-form">
        {selection.mode !== 'AGENT' && <>
          <label>Modell<select value={selection.model ? JSON.stringify(selection.model) : ''} onChange={(e) => change({
            ...selection, model: models.find((value) => JSON.stringify(value.model) === e.currentTarget.value)?.model,
            outputTokens: undefined })}>
            <option value="">Automatisch</option>
            {models.map(({ model }) => <option key={JSON.stringify(model)} value={JSON.stringify(model)}>{model.name}</option>)}
          </select></label>
          <label>Ausgabelimit (Tokens)<input type="number" min={1} max={Math.min(profile?.maxOutput ?? 16384,
            models.find((item) => JSON.stringify(item.model) === JSON.stringify(selection.model))?.maxOutput ?? 16384)}
            value={selection.outputTokens ?? ''} onChange={(e) => change({ ...selection,
              outputTokens: e.currentTarget.value ? Number(e.currentTarget.value) : undefined })} /></label>
        </>}
        <label className="checkbox-field"><input type="checkbox" checked={selection.context === 'message'}
          onChange={(e) => change({ ...selection, context: e.currentTarget.checked ? 'message' : 'recent' })} /> Nur neue Nachricht verwenden</label>
      </div>
    </details>
  </div>
}

function Composer({ draft, onDraft, onSend, onCancel, disabled, busy, cancelling, online, mode, state, error, voiceAction }:
  { draft: string; onDraft: (value: string) => void; onSend: () => Promise<void>; onCancel?: () => void; disabled: boolean;
    busy: boolean; cancelling: boolean; online: boolean; mode: AssistantMode; state?: string; error?: unknown; voiceAction?: ReactNode }) {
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
        {voiceAction}{onCancel && <button className="button icon-button" type="button" disabled={cancelling || !online} onClick={onCancel}
          aria-label="Antwort abbrechen" title="Antwort abbrechen"><CircleStop size={22} aria-hidden /></button>}
        <button className="button primary composer-send" type="submit" disabled={!send} aria-label="Nachricht senden" title="Nachricht senden">
          <Send size={19} aria-hidden />
        </button>
      </div>
    </form>
  </div>
}

function Turn({ row, last, fork, inspect, act, allow, result, speak }: { row: ChatTurn; last: boolean; allow: boolean; inspect: () => void;
  fork: (prompt: string) => void; act: (action: 'retry' | 'regenerate' | 'continue') => void; result: () => void; speak?: () => void }) {
  return <article className="chat-turn">
    <div className="user-message">
      <p>{row.prompt ?? 'Nachricht nicht mehr gespeichert.'}</p>
      {row.prompt && <button className="button quiet-action" type="button" onClick={() => fork(row.prompt!)}>In neuem Chat bearbeiten</button>}
    </div>
    <div className="assistant-message"><span className="message-icon" aria-hidden>{row.task.type === 'run' ? <Bot size={19} /> : <Sparkles size={19} />}</span>
      <div className="assistant-message-body">
        <div className="message-title"><strong>{row.task.type === 'run' ? 'Agent' : 'Assistant'}</strong>
          {row.resolution && <span className="muted">{row.resolution.profileName} · {row.resolution.model} · {
            ({ DIRECT: 'Schnell', ANALYSIS: 'Analyse', CREATIVE: 'Kreativ', AGENT: 'Agent' })[row.resolution.mode]}</span>}
          {row.originId && <span className="muted">Neue Variante</span>}
          {row.resolution && resolutionLabels[row.resolution.reason] && <span className="muted">{resolutionLabels[row.resolution.reason]}</span>}</div>
        {row.answer ? <Markdown text={row.answer} /> : <p className="muted">{turnActive(row) ? statusLabel(row.status, row.task.type) :
          row.reason ? taskReason(row.reason) : 'Antwort nicht verfügbar.'}</p>}
        {row.finishReason === 'length' && <p className="message-note" role="status">Die Antwort hat das Ausgabelimit erreicht.</p>}
        {row.answer && ['FAILED', 'INTERRUPTED', 'CANCELLED'].includes(row.status) &&
          <p className="message-note">Teilantwort · {row.reason ? taskReason(row.reason) : statusLabel(row.status, row.task.type)}</p>}
        <div className="message-actions">
          {row.status === 'SUCCEEDED' && row.answer && <>
            <button type="button" className="button quiet-action" onClick={result}><FileText size={16} aria-hidden /> Ergebnisse</button>
            {speak && <button type="button" className="button quiet-action" onClick={speak}><Volume2 size={16} aria-hidden /> Vorlesen</button>}
            {last && allow && row.finishReason === 'length' && <button type="button" className="button quiet-action"
              onClick={() => act('continue')}>Fortsetzen</button>}
          </>}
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

function ChatView({ id, draft, setDraft, requestTurn, fork, update, deleted, header, busy, enabled, online, delivered, startupError, selection, voiceMode, alternateView, capability, preferences }: {
  id: string; draft: string; setDraft: (value: string) => void; requestTurn: (id: string, input: Submission) => Promise<ChatTurn>;
  fork: (mode: ChatMode, id: string, prompt: string) => void; update: () => void; deleted: () => void;
  header: ReactNode; busy: boolean; enabled: AssistantMode[]; online: boolean; delivered?: ChatTurn; startupError?: unknown;
  selection: AssistantSelection; voiceMode: boolean; alternateView: To; capability?: VoiceStatus; preferences?: WorkspacePreferences;
}) {
  const [snapshot, setSnapshot] = useState<ConversationSnapshot>()
  const [receivedTurns, setTurns] = useState<ChatTurn[]>([])
  const turns = useMemo(() => delivered ? mergeTurns(receivedTurns, [delivered]) : receivedTurns, [delivered, receivedTurns])
  const [now, setNow] = useState(Date.now)
  const [cursor, setCursor] = useState<string | null>(null)
  const [error, setError] = useState<unknown>()
  const [loadError, setLoadError] = useState<unknown>()
  const [inspection, setInspection] = useState<string>()
  const [resultTurn, setResultTurn] = useState<ChatTurn>()
  const voice = useVoice(id, capability)
  const [voiceId, setVoiceId] = useState<string>()
  const [transcript, setTranscript] = useState('')
  const heard = useRef<string>(null)
  const focusVoice = useRef(voiceMode)
  const { stage: voiceStage, stop: stopVoice } = voice
  useEffect(() => {
    if (focusVoice.current !== voiceMode && voiceStage !== 'idle' && voiceStage !== 'stopped') stopVoice()
    focusVoice.current = voiceMode
  }, [voiceMode, voiceStage, stopVoice])
  const speechAvailable = capability?.stt || capability?.tts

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
  const playback = useRef(voice.play)
  useEffect(() => { playback.current = voice.play }, [voice.play])
  useEffect(() => {
    if (latest?.id && latest.id === heard.current && !turnActive(latest)) {
      heard.current = null
      if (latest.status === 'SUCCEEDED' && voiceMode && preferences?.autoPlayback) void playback.current(latest.id, preferences.voice)
    }
  }, [latest, preferences?.autoPlayback, preferences?.voice, voiceMode])
  const approvalRun = latest?.task.type === 'run' && latest.status === 'WAITING_FOR_APPROVAL' ? latest.task.id : null
  const readApproval = useCallback((signal: AbortSignal) => approvalRun ? api.agentRun(approvalRun, signal) : Promise.resolve(null), [approvalRun])
  const approval = usePolling(readApproval, 5500)

  const atTail = useRef(true)

  const accept = useCallback((items: ChatTurn[]) => {
    setTurns((previous) => mergeTurns(previous, items))
    if (!atTail.current) setPendingNew(true)
  }, [])
  useEffect(() => {
    if (!inspection && !approvalRun) return
    const timer = setInterval(() => setNow(Date.now()), 15000)
    return () => clearInterval(timer)
  }, [inspection, approvalRun])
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
    try {
      const row = await requestTurn(id, input)
      if ('text' in input) {
        setDraft('')
        if (input.voiceId) { setTranscript(''); setVoiceId(undefined); heard.current = row.id }
      }
      accept([row])
      update()
    } catch (cause) { setError(cause) }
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
  const allow = !active && !chat.archivedAt && enabled.includes(selection.mode ?? chat.mode) && online && !busy
  const closeInspection = () => setInspection(undefined)
  const taskPanel = inspectionRow ? <TaskInspector key={inspection} detail={inspectionRow} open={setInspection} close={closeInspection}
    scope="own" refresh={inspector.refresh} now={now} /> : inspector.error ? <ErrorState error={inspector.error.cause} retry={inspector.refresh} /> : <LoadingState />
  const received = (value: string, voiceId: string) => {
    setVoiceId(voiceId)
    if (focusVoice.current) setTranscript(value)
    else setDraft(draft.trim() ? draft + '\n' + value : value)
  }
  const dictation = capability?.stt && !!navigator.mediaDevices && online && !chat.archivedAt ? <button className="button icon-button" type="button"
    aria-label={voice.stage === 'recording' ? 'Diktat beenden' : 'Diktieren'} onClick={() => {
      if (voice.stage === 'recording') void voice.finish(received)
      else if (voice.stage === 'permission' || voice.stage === 'transcribing') voice.stop()
      else void voice.record(received)
    }}><Mic size={20} aria-hidden /></button> : undefined
  return <div className={`conversation-layout ${(inspection || resultTurn) && !compact ? 'conversation-with-inspector' : ''}`}>
  <section className="chat-main" aria-label="Chat">
    <div className="chat-header">{header}<div className="chat-heading"><h1>{chat.title}</h1>
      <span>{latest?.resolution?.profileName}{chat.archivedAt && ' · Archiviert'}</span></div>
      {(speechAvailable || voiceMode) && <Link className="button secondary" to={alternateView}>{voiceMode ? 'Textansicht' : 'Sprachdialog'}</Link>}
      <details className="context-menu"><summary className="button icon-button" aria-label="Chat-Aktionen"><Ellipsis size={23} aria-hidden /></summary>
        <div className="menu-panel">
          <button type="button" onClick={() => { const name = window.prompt('Chat umbenennen', chat.title)?.trim(); if (name) void change({ title: name.slice(0, 100) }) }}>Umbenennen</button>
          <button type="button" onClick={() => void change({ archived: !chat.archivedAt })}>{chat.archivedAt ? 'Wiederherstellen' : 'Archivieren'}</button>
          <button type="button" className="danger-text" disabled={active} onClick={() => void erase()}>Chat löschen</button>
        </div>
      </details>
    </div>
    <audio ref={voice.audio} preload="none" />
    {voice.error !== undefined && <ErrorState error={voice.error} />}
    {voice.message && <p className="composer-hint" role="status">{voice.message}</p>}
    <div className="chat-scroll voice-dashboard" hidden={!voiceMode}>
      <section className="voice-panel" aria-label="Sprachdialog">
        <h2>Sprachdialog</h2>
        <p role="status">{voice.stage === 'idle' ? active && latest ? statusLabel(latest.status, latest.task.type) :
          speechAvailable ? 'Bereit' : 'Sprache nicht verfügbar' : ({
          permission: 'Mikrofonfreigabe', recording: 'Aufnahme läuft', transcribing: 'Transkription läuft',
          loading: 'Audio wird erzeugt', speaking: 'Wiedergabe läuft', stopped: 'Unterbrochen',
        })[voice.stage]}</p>
        <meter aria-label="Mikrofonpegel" min={0} max={1} value={voice.level} />
        {capability?.stt && !!navigator.mediaDevices && <button type="button" className="button primary voice-record" disabled={!online || voice.stage === 'permission'}
          onClick={() => voice.stage === 'recording' ? void voice.finish(received) : void voice.record(received)}>
          <Mic size={26} aria-hidden />{voice.stage === 'recording' ? 'Aufnahme beenden' : 'Aufnahme starten'}</button>}
        <label>Transkript<textarea value={transcript} rows={4} maxLength={8192} onChange={(e) => setTranscript(e.currentTarget.value)} /></label>
        <div className="action-row">
          <button type="button" className="button primary" disabled={!allow || !transcript.trim()} onClick={() => {
            voice.stop(); void send({ text: transcript.trim(), voiceId })
          }}>Transkript senden</button>
          <button type="button" className="button secondary" onClick={() => { voice.stop(); setTranscript(''); setVoiceId(undefined) }}>Verwerfen</button>
        </div>
        {latest && <><Link className="text-link" to={`/aufgaben?${latest.task.type}=${latest.task.id}`}>Auftrag öffnen</Link>
          {active && <button type="button" className="button secondary" disabled={cancelling}
            onClick={() => { voice.stop(); setCancelling(true); void api.cancelTurn(id, latest.id).then(() => setReload((value) => value + 1), setError).finally(() => setCancelling(false)) }}>
            Auftrag abbrechen</button>}
          {latest.answer && <p className="voice-answer">Die Antwort ist im Chat verfügbar.</p>}
          {latest.status === 'SUCCEEDED' && latest.answer && capability?.tts && <button type="button" className="button secondary"
            onClick={() => void voice.play(latest.id, preferences?.voice)}><Volume2 size={18} aria-hidden /> Vorlesen</button>}</>}
        <label>Lautstärke<input type="range" min={0} max={1} step={0.05} value={voice.volume}
          onChange={(e) => voice.setVolume(Number(e.currentTarget.value))} /></label>
      </section>
    </div>
    {(voice.stage === 'speaking' || voice.stage === 'loading' || voice.stage === 'transcribing' || voice.stage === 'permission') &&
      <button type="button" className="button secondary voice-stop" onClick={voice.stop}>Audio stoppen</button>}
    <div className="chat-scroll" hidden={voiceMode} ref={viewport} tabIndex={0} aria-label="Nachrichtenverlauf" onScroll={() => {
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
          fork={(prompt) => fork(chat.mode, id, prompt)} inspect={() => { setResultTurn(undefined); setInspection(`${row.task.type}:${row.task.id}`) }}
          result={() => { setInspection(undefined); setResultTurn(row) }} speak={capability?.tts ? () => void voice.play(row.id, preferences?.voice) : undefined}
          act={(action) => void send({ action, turnId: row.id })} />)}
        {approval.data?.steps.map((step) => <ApprovalCard key={step.id} run={approval.data!.id} step={step} now={now} changed={() => {
          approval.refresh(); setReload((value) => value + 1)
        }} />)}
      </div>
    </div>
    {!voiceMode && !stick && <button className="button secondary jump-latest" type="button" onClick={() => { if (viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight }}>
      <ArrowDown size={16} aria-hidden />{pendingNew ? 'Neue Nachrichten' : 'Zur neuesten Nachricht'}</button>}
    {!voiceMode && <Composer draft={draft} onDraft={setDraft} mode={selection.mode ?? chat.mode} voiceAction={dictation}
      onSend={() => send({ text: draft.trim(), voiceId })}
      online={online} busy={busy} disabled={!allow} cancelling={cancelling || latest?.status === 'CANCEL_REQUESTED'}
      state={chat.archivedAt ? 'Chat zum Fortsetzen wiederherstellen' : active && latest ? statusLabel(latest.status, latest.task.type) :
        !enabled.includes(selection.mode ?? chat.mode) ? 'Der Modus ist derzeit nicht verfügbar' : undefined}
      error={error ?? startupError} onCancel={active && latest ? () => {
        setError(undefined); setCancelling(true)
        void api.cancelTurn(id, latest.id).then(() => setReload((value) => value + 1), setError).finally(() => setCancelling(false))
      } : undefined} />}
    {voiceMode && error !== undefined && <ErrorState error={error} />}
  </section>
  {inspection && !compact && <aside className="conversation-inspector" aria-label="Auftragsdetails">{taskPanel}</aside>}
  {compact && <Drawer title="Auftragsdetails" open={Boolean(inspection)} onClose={closeInspection}>{taskPanel}</Drawer>}
  {resultTurn?.answer && (!compact ? <aside className="conversation-inspector" aria-label="Ergebnisse">
    <button className="button quiet-action" onClick={() => setResultTurn(undefined)}>Ergebnisse schließen</button>
    <TurnResults key={resultTurn.id} turn={resultTurn.id} answer={resultTurn.answer} />
  </aside> : <Drawer title="Ergebnisse" open onClose={() => setResultTurn(undefined)}>
    <TurnResults key={resultTurn.id} turn={resultTurn.id} answer={resultTurn.answer} />
  </Drawer>)}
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

export function Assistant({ voiceMode = false }: { voiceMode?: boolean }) {
  const [query, setQuery] = useSearchParams()
  const location = useLocation()
  const { session } = useAuth()
  const id = query.get('chat')
  const legacy = query.get('job')
  const online = useOnline()
  const { data: options, error: capabilitiesError, refresh } = usePolling(api.assistantOptions, 10000)
  const { data: preferences } = usePolling(api.preferences, 15000)
  const { data: capability, error: speechError, refresh: refreshSpeech } = usePolling(api.voiceStatus, 10000)
  const speechAvailable = capability?.stt || capability?.tts
  const [picked, setPicked] = useState<AssistantSelection>()
  const profileId = picked ? picked.profileId : preferences?.profileId
  const profile = options?.profiles.find((item) => item.id === profileId) ??
    options?.profiles.find((item) => item.id === 'allgemein') ?? options?.profiles[0]
  const selection = { mode: query.get('mode') === 'agent' ? 'AGENT' as const : 'AUTO' as const,
    outputTokens: preferences?.outputTokens, ...picked, profileId: profileId ? profile?.id : undefined }
  const enabled = options?.modes.filter((item) => item.available && (item.mode === 'AUTO' || profile?.modes.includes(item.mode))).map((item) => item.mode) ?? []
  const mode: ChatMode = selection.mode === 'AGENT' ? 'AGENT' : 'DIRECT'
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
  const reference = query.get('result')
  const referenceVersion = Number(query.get('version')) || undefined
  const [referenceDraft, setReferenceDraft] = useState<{ id: string; title: string; version: number }>()
  const referenceByChat = useRef(new Map<string, { resultId: string; resultVersion: number }>())
  useEffect(() => {
    if (!reference || id) return
    const controller = new AbortController()
    void api.result(reference, controller.signal, referenceVersion).then((value) => setReferenceDraft({ id: reference, title: value.title, version: value.version }),
      (cause: unknown) => { if (!controller.signal.aborted) setInitialError(cause) })
    return () => controller.abort()
  }, [id, reference, referenceVersion])
  const draft = drafts[id ?? 'new'] ?? ''
  useEffect(() => {
    if (!draft.trim()) return
    const before = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    const navigate = (event: MouseEvent) => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || !(event.target instanceof Element)) return
      const link = event.target.closest<HTMLAnchorElement>('a[href]')
      if (!link || link.target || link.origin !== window.location.origin) return
      if (link.pathname === location.pathname && link.search === location.search) return
      if (link.pathname !== location.pathname && isConversationTab(link.pathname) && new URLSearchParams(link.search).get('chat') === id) return
      if (!window.confirm('Du hast einen ungesendeten Entwurf. Diese Ansicht verlassen?')) {
        event.preventDefault()
        event.stopPropagation()
      }
    }
    window.addEventListener('beforeunload', before)
    document.addEventListener('click', navigate, true)
    return () => { window.removeEventListener('beforeunload', before); document.removeEventListener('click', navigate, true) }
  }, [draft, id, location.pathname, location.search])
  const draftFor = (key: string, value: string) => setDrafts((old) => ({ ...old, [key]: value }))
  const update = () => setHistoryUpdate((old) => old + 1)
  const navigate = (next: string) => setQuery({ chat: next })
  const newChat = () => { setInitialError(undefined); setQuery({}); setDrawer(false) }

  async function requestTurn(chat: string, input: Submission) {
    if (submitting.current.has(chat)) throw new ApiError(409, 'CHAT_BUSY', null)
    submitting.current.add(chat)
    setBusy((previous) => [...previous, chat])
    const resolvedInput: Submission = { ...input, ...selection,
      ...('text' in input ? referenceByChat.current.get(chat) : { profileId: selection.profileId ?? 'allgemein' }) }
    const encoded = JSON.stringify(resolvedInput)
    const existing = pending.current.get(chat)
    const key = existing?.encoded === encoded ? existing.key : crypto.randomUUID()
    pending.current.set(chat, { encoded, key })
    try {
      const row = await api.sendChat(chat, resolvedInput, key)
      pending.current.delete(chat)
      referenceByChat.current.delete(chat)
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
      if (reference && referenceDraft?.id === reference) referenceByChat.current.set(next, { resultId: reference, resultVersion: referenceDraft.version })
      initialId.current = null
      const text = draft.trim()
      draftFor(next, voiceMode ? draft : text)
      draftFor('new', '')
      update()
      if (!selectedRef.current) navigate(next)
      if (voiceMode) return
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

  const historyButton = <button type="button" className="button icon-button history-toggle" aria-label={showHistory ? 'Chatverlauf ausblenden' : 'Chatverlauf anzeigen'}
    aria-expanded={showHistory} onClick={() => setShowHistory(!showHistory)}>{showHistory ? <PanelLeftClose size={20} aria-hidden /> : <PanelLeftOpen size={20} aria-hidden />}</button>
  const mobileHistory = <button type="button" className="button icon-button mobile-history" aria-label="Chatverlauf öffnen"
    aria-haspopup="dialog" onClick={() => setDrawer(true)}><History size={21} aria-hidden /></button>
  useEffect(() => {
    function shortcuts(event: KeyboardEvent) {
      if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey || event.isComposing) return
      if (event.code === 'KeyN') { event.preventDefault(); setQuery({}); setDrawer(false) }
      if (event.code === 'KeyF') {
        event.preventDefault()
        if (mobile) setDrawer(true); else setShowHistory(true)
        setTimeout(() => document.querySelector<HTMLInputElement>('.history-actions input[aria-label="Chats suchen"]')?.focus(), 50)
      }
    }
    window.addEventListener('keydown', shortcuts)
    return () => window.removeEventListener('keydown', shortcuts)
  }, [mobile, setQuery])

  if (!voiceMode && (query.has('node') || query.has('model')) && session.status === 'authenticated' && session.user.role === 'ADMIN') {
    return <Navigate to={`/admin/playground${location.search}${location.hash}`} replace />
  }
  const alternateView = workspaceTabLink(voiceMode ? '/assistant' : '/sprache', location)
  if (!voiceMode && query.get('voice') === '1') return <Navigate to={alternateView} replace />
  const header = <>{historyButton}{mobileHistory}<ModeControls selection={selection} options={options} change={setPicked} /></>
  const history = <HistoryPanel current={id} update={historyUpdate} close={() => setDrawer(false)} onNew={newChat} voiceMode={voiceMode} />
  return <div className={`chat-workspace ${showHistory ? 'history-visible' : ''}`}>
    {showHistory && !mobile && <aside className="chat-history" aria-label="Chatverlauf">{history}</aside>}
    {mobile && <Drawer title="Chatverlauf" open={drawer} onClose={() => setDrawer(false)}>{history}</Drawer>}
    {id ? <ChatView key={id} id={id} header={header} draft={draft} setDraft={(value) => draftFor(id, value)} requestTurn={requestTurn}
      fork={(...args) => void fork(...args)} update={update} deleted={() => { update(); newChat(); draftFor(id, '') }}
      busy={busy.includes(id)} enabled={enabled} online={online} selection={selection} capability={capability} preferences={preferences}
      voiceMode={voiceMode} alternateView={alternateView} delivered={delivered[id]} startupError={startupError?.id === id ? startupError.error : initialError} /> : voiceMode ?
      <section className="chat-main" aria-label="Sprache">
        <div className="chat-header">{header}</div>
        <div className="chat-scroll chat-empty voice-dashboard"><div className="chat-welcome">
          <div className="welcome-mark"><Mic size={27} aria-hidden /></div>
          <h1>Sprache</h1>
          <p>Starte einen Sprachdialog oder öffne einen Chat aus dem Verlauf.</p>
          <button type="button" className="button primary" disabled={!online || !speechAvailable || busy.includes('new')}
            onClick={() => void start()}>{busy.includes('new') ? 'Sprachdialog wird geöffnet …' : 'Sprachdialog starten'}</button>
          {!online ? <p role="status">Du bist offline.</p> : speechError ? <ErrorState error={speechError.cause} retry={refreshSpeech} /> :
            !speechAvailable && <p role="status">{capability ? 'Sprache ist derzeit nicht verfügbar.' : 'Sprachdienste werden geprüft …'}</p>}
          {initialError !== undefined && <ErrorState error={initialError} />}
        </div></div>
      </section> : legacy ? <LegacyOutput key={legacy} job={legacy} /> :
      <section className="chat-main" aria-label="Neuer Chat">
        <div className="chat-header">{header}<div className="chat-heading"><h2>Neuer Chat</h2></div>
          {speechAvailable && <Link className="button secondary" to={alternateView}><Mic size={17} aria-hidden /> Sprachdialog</Link>}
        </div>
        <div className="chat-scroll chat-empty"><Welcome onPrompt={(value) => draftFor('new', value)} /></div>
        {reference && referenceDraft?.id === reference && <div className="composer-hint">Ergebniskontext · {referenceDraft.title}
          <button className="button quiet-action" type="button" onClick={() => setQuery({})}>Entfernen</button></div>}
        {capabilitiesError && <ErrorState error={capabilitiesError.cause} retry={refresh} />}
        <Composer draft={draft} onDraft={(value) => draftFor('new', value)} mode={selection.mode} onSend={start} online={online}
          busy={busy.includes('new')} cancelling={false} disabled={!enabled.includes(selection.mode) || Boolean(reference && referenceDraft?.id !== reference)} error={initialError}
          state={!options ? 'Verfügbarkeit wird geprüft …' : !enabled.includes(selection.mode) ? 'Der Modus ist derzeit nicht verfügbar' : undefined} />
      </section>}
  </div>
}
