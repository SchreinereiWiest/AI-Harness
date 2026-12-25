import type { AgentStatus } from '@ai-harness/shared'

export const agentLabels: Record<AgentStatus, string> = {
  QUEUED: 'Eingereiht', RUNNING: 'Agent arbeitet', WAITING_FOR_TOOL: 'Wartet auf Werkzeug',
  WAITING_FOR_APPROVAL: 'Wartet auf Freigabe', CANCEL_REQUESTED: 'Abbruch angefragt',
  SUCCEEDED: 'Fertig', FAILED: 'Fehlgeschlagen', CANCELLED: 'Abgebrochen', INTERRUPTED: 'Unterbrochen',
}
