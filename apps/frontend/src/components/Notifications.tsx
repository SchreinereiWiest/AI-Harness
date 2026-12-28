import { Bell } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import type { NoticeKind } from '@ai-harness/shared'
import { api } from '../api'
import { usePolling } from '../hooks/usePolling'
import { Drawer } from './Drawer'
import { ErrorState } from './States'

const labels: Record<NoticeKind, string> = { COMPLETED: 'Aufgabe fertig', FAILED: 'Aufgabe fehlgeschlagen', APPROVAL: 'Freigabe erforderlich' }

export function Notifications() {
  const feed = usePolling(api.notices, 6500)
  const { data: preferences } = usePolling(api.preferences, 16000)
  const [open, setOpen] = useState(false)
  const [kind, setKind] = useState<NoticeKind | ''>('')
  const [error, setError] = useState<unknown>()
  const unread = feed.data?.filter((item) => !item.read) ?? []
  async function mark(keys: string[]) {
    if (!keys.length) return
    try { await api.readNotices(keys); feed.refresh(); setError(undefined) } catch (cause) { setError(cause) }
  }
  return <>
    <button className="button icon-button notification-button" type="button" aria-label={`Mitteilungen, ${unread.length} ungelesen`}
      onClick={() => { setOpen(true); feed.refresh() }}><Bell size={20} aria-hidden />{!preferences?.muted && unread.length > 0 && <span>{unread.length}</span>}</button>
    <Drawer title="Mitteilungen" open={open} onClose={() => setOpen(false)}>
      <div className="notification-center">
        <div className="action-row">
          <select aria-label="Mitteilungen filtern" value={kind} onChange={(e) => setKind(e.currentTarget.value as NoticeKind | '')}>
            <option value="">Alle</option>{Object.entries(labels).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
          </select>
          <button className="button secondary" disabled={!unread.length} onClick={() => void mark(unread.map((item) => item.id))}>Alle gelesen</button>
        </div>
        {(error !== undefined || feed.error) && <ErrorState error={error ?? feed.error?.cause} />}
        {!feed.data?.some((item) => !kind || item.kind === kind) && <p className="muted">Keine Mitteilungen.</p>}
        <ul className="notification-list">{feed.data?.filter((item) => !kind || item.kind === kind).map((item) =>
          <li key={item.id} className={item.read ? '' : 'notice-unread'}>
            <Link to={`/aufgaben?${item.task.type}=${item.task.id}`} onClick={() => {
              if (!item.read) void mark([item.id]); setOpen(false)
            }}><strong>{labels[item.kind]}</strong></Link>
            <time dateTime={item.at}>{new Date(item.at).toLocaleString('de-DE')}</time>
            {item.conversationId && <Link className="text-link" to={'/assistant?chat=' + item.conversationId} onClick={() => {
              if (!item.read) void mark([item.id]); setOpen(false)
            }}>Chat öffnen</Link>}
            {!item.read && <button className="button quiet-action" onClick={() => void mark([item.id])}>Gelesen</button>}
          </li>)}</ul>
      </div>
    </Drawer>
  </>
}
