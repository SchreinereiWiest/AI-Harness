import type { ChatTurn, TaskStage, TaskStatus, TaskType, JobStatus, AgentStatus } from '@ai-harness/shared'
import { agentLabels } from './agentLabels'
import { jobLabels, reasonText } from './inferenceLabels'

export const stageLabels: Record<TaskStage, string> = {
  waiting: 'Wartend', active: 'Aktiv', approval: 'Freigaben', done: 'Fertig', failed: 'Fehler', stopped: 'Abgebrochen',
}

export function stageOf(status: TaskStatus): TaskStage {
  switch (status) {
    case 'QUEUED': case 'WAITING_RESOURCES': return 'waiting'
    case 'WAITING_FOR_APPROVAL': return 'approval'
    case 'SUCCEEDED': return 'done'
    case 'FAILED': case 'INTERRUPTED': return 'failed'
    case 'CANCELLED': return 'stopped'
    default: return 'active'
  }
}

const statusLabels = { ...jobLabels, ...agentLabels }
export const statusLabel = (status: TaskStatus, type?: TaskType) => type === 'job' ? jobLabels[status as JobStatus] :
  type === 'run' ? agentLabels[status as AgentStatus] : statusLabels[status]
export const turnActive = ({ status }: ChatTurn) => ['waiting', 'active', 'approval'].includes(stageOf(status))

const events: Record<string, string> = {
  DISPATCH: 'An Runtime gesendet', DISPATCH_UNKNOWN: 'Ausführung konnte nicht bestätigt werden',
  RUNTIME_STATE_UNKNOWN: 'Runtime-Zustand unbekannt', RUNTIME_TIMEOUT: 'Zeitlimit erreicht',
  RUNTIME_ACCEPTED: 'Runtime hat den Auftrag angenommen', MODEL_QUEUED: 'Modellauftrag eingereiht',
  TOOL_APPROVAL: 'Werkzeugfreigabe angefragt', TOOL_APPROVED: 'Werkzeug freigegeben',
  TOOL_DENIED: 'Werkzeug abgelehnt', TOOL_COMPLETED: 'Werkzeug abgeschlossen',
  AGENT_RUNTIME_UNAVAILABLE: 'Agent derzeit nicht verfügbar', AGENT_EXECUTION_UNVERIFIED: 'Modellausführung nicht bestätigt',
  EVENT_GAP: 'Verbindungsunterbrechung im Runtime-Stream',
}
export function taskReason(value: string) {
  return events[value] ?? statusLabels[value as TaskStatus] ?? reasonText(value)
}
