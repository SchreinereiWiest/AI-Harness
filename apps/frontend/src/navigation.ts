import { Bot, Cable, Cpu, FlaskConical, Gauge, LayoutDashboard, ListChecks, MessagesSquare, Mic, Settings, ShieldCheck } from 'lucide-react'
import type { Location } from 'react-router-dom'

export const userNavigation = [
  { to: '/assistant', label: 'Assistant', icon: MessagesSquare },
  { to: '/aufgaben', label: 'Aufgaben', icon: ListChecks },
  { to: '/sprache', label: 'Sprache', icon: Mic },
  { to: '/einstellungen', label: 'Einstellungen', icon: Settings },
]

export const adminNavigation = [
  { to: '/admin', label: 'Systemübersicht', icon: LayoutDashboard },
  { to: '/admin/aufgaben', label: 'Aufgaben', icon: ListChecks },
  { to: '/admin/compute', label: 'Compute', icon: Gauge },
  { to: '/admin/modelle', label: 'Modelle', icon: Cpu },
  { to: '/admin/agents', label: 'Agents', icon: Bot },
  { to: '/admin/sicherheit', label: 'Sicherheit', icon: ShieldCheck },
  { to: '/admin/integrationen', label: 'Integrationen', icon: Cable },
  { to: '/admin/profile', label: 'Assistant-Profile', icon: MessagesSquare },
  { to: '/admin/playground', label: 'Playground', icon: FlaskConical },
  { to: '/admin/einstellungen', label: 'Systemeinstellungen', icon: Settings },
]

export function isConversationTab(pathname: string) {
  return /^\/(assistant|sprache)\/?$/i.test(pathname)
}

export function workspaceTabLink(to: string, from: Pick<Location, 'pathname' | 'search' | 'hash'>) {
  if (!isConversationTab(to) || !isConversationTab(from.pathname)) return to
  const query = new URLSearchParams(from.search)
  query.delete('voice')
  return { pathname: to, search: query.toString(), hash: from.hash }
}

const workspaceKey = (userId: string) => `ai-harness.workspace.${userId}`

export function rememberWorkspace(userId: string, admin: boolean) {
  try { localStorage.setItem(workspaceKey(userId), admin ? 'admin' : 'user') } catch { /* Optional display preference. */ }
}

export function previousWorkspace(userId: string) {
  try { return localStorage.getItem(workspaceKey(userId)) === 'admin' } catch { return false }
}
