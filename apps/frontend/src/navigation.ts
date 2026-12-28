import { Bot, Cable, Cpu, FlaskConical, Gauge, LayoutDashboard, ListChecks, MessagesSquare, Settings } from 'lucide-react'

export const userNavigation = [
  { to: '/assistant', label: 'Assistant', icon: MessagesSquare },
  { to: '/aufgaben', label: 'Aufgaben', icon: ListChecks },
  { to: '/einstellungen', label: 'Einstellungen', icon: Settings },
]

export const adminNavigation = [
  { to: '/admin', label: 'Systemübersicht', icon: LayoutDashboard },
  { to: '/admin/aufgaben', label: 'Aufgaben', icon: ListChecks },
  { to: '/admin/compute', label: 'Compute', icon: Gauge },
  { to: '/admin/modelle', label: 'Modelle', icon: Cpu },
  { to: '/admin/agents', label: 'Agents', icon: Bot },
  { to: '/admin/integrationen', label: 'Integrationen', icon: Cable },
  { to: '/admin/profile', label: 'Assistant-Profile', icon: MessagesSquare },
  { to: '/admin/playground', label: 'Playground', icon: FlaskConical },
  { to: '/admin/einstellungen', label: 'Systemeinstellungen', icon: Settings },
]

const workspaceKey = (userId: string) => `ai-harness.workspace.${userId}`

export function rememberWorkspace(userId: string, admin: boolean) {
  try { localStorage.setItem(workspaceKey(userId), admin ? 'admin' : 'user') } catch { /* Optional display preference. */ }
}

export function previousWorkspace(userId: string) {
  try { return localStorage.getItem(workspaceKey(userId)) === 'admin' } catch { return false }
}
