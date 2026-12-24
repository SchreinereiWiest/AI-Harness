import {
  Bot, Cable, Cpu, Gauge, LayoutDashboard, ListChecks, MessagesSquare, Settings,
} from 'lucide-react'

export const overview = { to: '/', label: 'Übersicht', icon: LayoutDashboard }

export const placeholders = [
  { to: '/agents', label: 'Agents', icon: Bot },
]

const areas = [
  { to: '/assistant', label: 'Assistant', icon: MessagesSquare },
  { to: '/aufgaben', label: 'Aufgaben', icon: ListChecks },
  ...placeholders,
  { to: '/modelle', label: 'Modelle', icon: Cpu },
  { to: '/compute', label: 'Compute', icon: Gauge },
  { to: '/integrationen', label: 'Integrationen', icon: Cable },
]

export const settings = { to: '/einstellungen', label: 'Einstellungen', icon: Settings }
export const navigation = [overview, ...areas, settings]
