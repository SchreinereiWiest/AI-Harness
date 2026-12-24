import type { JobStatus } from '@ai-harness/shared'

export const jobLabels: Record<JobStatus, string> = {
  QUEUED: 'Eingereiht',
  WAITING_RESOURCES: 'Wartet auf Ressourcen',
  RUNNING: 'Läuft',
  CANCEL_REQUESTED: 'Abbruch angefordert',
  SUCCEEDED: 'Abgeschlossen',
  FAILED: 'Fehlgeschlagen',
  CANCELLED: 'Abgebrochen',
  INTERRUPTED: 'Unterbrochen',
}

const reasons: Record<string, string> = {
  INFERENCE_DISABLED: 'Inferenz ist für diese Node deaktiviert.',
  INFERENCE_TARGET_BLOCKED: 'Der separate Inferenz-Endpunkt braucht eine Betreiberfreigabe.',
  NODE_DRAINING: 'Die Node befindet sich in Wartung.',
  NODE_OFFLINE: 'Ollama ist derzeit nicht erreichbar.',
  NODE_CONFIG_CHANGED: 'Die Node-Konfiguration wird neu eingelesen.',
  MODEL_STATE_UNAVAILABLE: 'Der Modellbestand oder Ladezustand ist nicht aktuell.',
  TELEMETRY_UNAVAILABLE: 'Die GPU-Telemetrie ist veraltet, unvollständig oder fehlerhaft.',
  GPU_BUSY: 'Die GPU meldet laufende Aktivität.',
  NODE_HELD: 'Die Node wartet auf den Abgleich eines unterbrochenen Auftrags.',
  CAPACITY_EXHAUSTED: 'Die parallelen Auftragsplätze sind belegt.',
  MODEL_NOT_ELIGIBLE: 'Modell, Aufgabentyp oder Parameter sind für die Node nicht freigegeben.',
  MEMORY_ESTIMATE_REQUIRED: 'Für das Modell fehlt eine VRAM-Schätzung.',
  INSUFFICIENT_VRAM: 'Der verfügbare VRAM reicht für Auftrag und Sicherheitsreserve nicht aus.',
  NO_ELIGIBLE_NODE: 'Es gibt kein geeignetes Deployment für diese Modellreferenz.',
  QUEUE_TIMEOUT: 'Die maximale Wartezeit ist abgelaufen.',
  WORKER_INTERRUPTED: 'Der Worker wurde während des Auftrags unterbrochen.',
  LEASE_EXPIRED: 'Der Worker hat seine Auftragslease verloren.',
  CANCELLED_BY_USER: 'Der Auftrag wurde abgebrochen.',
  PROVIDER_BLOCKED: 'Das Inferenzziel ist gesperrt.',
  PROVIDER_TIMEOUT: 'Der Provider hat das Zeitlimit überschritten.',
  PROVIDER_UNREACHABLE: 'Der Inferenzdienst ist nicht erreichbar.',
  PROVIDER_UNAUTHORIZED: 'Der Inferenz-Proxy hat die Anmeldung abgewiesen.',
  PROVIDER_INVALID_RESPONSE: 'Der Provider lieferte eine ungültige oder unvollständige Antwort.',
  EMPTY_RESPONSE: 'Das Modell hat den Auftrag ohne sichtbare Textantwort abgeschlossen.',
  EXCLUSIVE_TEST: 'Der Auftrag wurde als exklusiver Test reserviert.',
  MANUAL_NODE: 'Die ausgewählte Node erfüllt die Freigabe und Ressourcenprüfung.',
  RESIDENT_MODEL: 'Das geeignete Modell war bereits geladen.',
  AVAILABLE_VRAM: 'Die Node wurde nach freiem VRAM und belegten Auftragsplätzen ausgewählt.',
}

export function reasonText(reason: string | null) {
  return reason ? reasons[reason] ?? 'Der Auftrag konnte derzeit nicht ausgeführt werden.' : null
}

export function seconds(value: number | null) {
  return value === null ? 'N/A' : `${(value / 1000).toLocaleString('de-DE', { maximumFractionDigits: 2 })} s`
}
