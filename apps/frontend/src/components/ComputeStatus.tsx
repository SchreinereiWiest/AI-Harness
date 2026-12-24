import type { ComputeNodeStatus, ServiceCheck, ServiceState } from '@ai-harness/shared'
import { formattedTime } from './computeFormatting'

const serviceLabels: Record<ServiceState, string> = {
  pending: 'Prüfung ausstehend',
  reachable: 'Erreichbar',
  unreachable: 'Nicht erreichbar',
  timeout: 'Zeitüberschreitung',
  unauthorized: 'Nicht autorisiert',
  invalid_response: 'Ungültige Antwort',
  blocked: 'Ziel gesperrt',
  disabled: 'Deaktiviert',
  unconfigured: 'Nicht konfiguriert',
}

const gpuLabels: Record<ComputeNodeStatus['gpuState'], string> = {
  pending: 'Prüfung ausstehend',
  available: 'Messdaten verfügbar',
  degraded: 'Warnung oder unvollständige Messdaten',
  missing: 'Keine GPU erkannt',
  unavailable: 'Keine aktuellen GPU-Daten',
  stale: 'Veraltete Messdaten',
  disabled: 'Deaktiviert',
  unconfigured: 'Keine Telemetrie konfiguriert',
}

export function ServiceBadge({ check }: { check: ServiceCheck }) {
  const neutral = ['pending', 'disabled', 'unconfigured'].includes(check.state)
  const tone = check.state === 'reachable' ? (check.stale ? 'unknown' : 'up') : neutral ? 'unknown' : 'down'
  return (
    <span className={`status status-${tone}`}>
      {serviceLabels[check.state]}{check.stale ? ' · Veraltet' : ''}
    </span>
  )
}

export function ServiceFacts({ title, check }: { title: string; check: ServiceCheck }) {
  return (
    <div className="service-facts">
      <div><strong>{title}</strong> <ServiceBadge check={check} /></div>
      <dl>
        <div><dt>Letzte Prüfung</dt><dd>{formattedTime(check.checkedAt)}</dd></div>
        <div><dt>Letzter Erfolg</dt><dd>{formattedTime(check.successfulAt)}</dd></div>
      </dl>
    </div>
  )
}

export function GpuBadge({ state }: { state: ComputeNodeStatus['gpuState'] }) {
  const tone = state === 'available' ? 'up' : ['degraded', 'missing', 'unavailable'].includes(state) ? 'down' : 'unknown'
  return <span className={`status status-${tone}`}>{gpuLabels[state]}</span>
}
