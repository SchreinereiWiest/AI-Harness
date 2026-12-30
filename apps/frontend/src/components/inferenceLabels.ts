import type { JobKind, JobStatus } from '@ai-harness/shared'

export const jobKindLabels: Record<JobKind, string> = {
  CHAT: 'Inferenz', EMBED: 'Text-Embedding', VISION: 'Bildanalyse', RENDER: 'Lokaler Render',
  MULTIMODAL_EMBED: 'Bild-/Text-Embedding',
}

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
  RENDER_UNAVAILABLE: 'Für diesen Auftrag ist kein freigegebener lokaler Render-Vertrag verfügbar.',
  MULTIMODAL_EXCLUSIVE: 'Die GPU ist für diesen Bild-/Text-Embedding-Auftrag reserviert.',
  RENDER_EXCLUSIVE: 'Die GPU ist für diesen Render-Auftrag reserviert.',
  INFERENCE_DISABLED: 'Inferenz ist für diese Node deaktiviert.',
  INFERENCE_TARGET_BLOCKED: 'Der separate Inferenz-Endpunkt braucht eine Betreiberfreigabe.',
  NODE_DRAINING: 'Die Node befindet sich in Wartung.',
  NODE_OFFLINE: 'Ollama ist derzeit nicht erreichbar.',
  NODE_CONFIG_CHANGED: 'Die Node-Konfiguration wird neu eingelesen.',
  MODEL_STATE_UNAVAILABLE: 'Der Modellbestand oder Ladezustand ist nicht aktuell.',
  RESIDENCY_UNSUPPORTED: 'Die Version oder Zuordnung der Runtime entspricht der Betreiberfreigabe nicht.',
  MODEL_SWITCH_NEEDED: 'Für diesen Auftrag muss Modellkapazität frei werden.',
  MODEL_SWITCH_REQUESTED: 'Der Modellwechsel ist für diesen Auftrag eingeplant.',
  MODEL_SWITCH_RESERVED: 'Ein älterer Auftrag wartet auf einen Modellwechsel.',
  MODEL_AWAITING_RELEASE: 'Der Scheduler wartet darauf, dass Ollama das residente Modell freigibt.',
  MODEL_RELEASE_UNCONFIRMED: 'Ollama oder der GPU-Exporter hat die Freigabe nicht innerhalb der Wechselzeit bestätigt.',
  MODEL_AWAITING_TELEMETRY: 'Der Scheduler wartet auf neue Modell- und GPU-Messwerte.',
  MODEL_RESIDENCY_EXTERNAL: 'Ein residentes Modell belegt Kapazität ohne bestätigte kurze Ablauffrist.',
  MODEL_RELEASE_CONFIRMED: 'Ollama meldet die Entladung und der gemessene VRAM reicht für die Reservierung.',
  MODEL_READY: 'Das freigegebene Modell ist bereits passend geladen.',
  MODEL_LOAD_PENDING: 'Die Node ist reserviert. Ollama kann das Modell jetzt laden.',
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
  PROVIDER_CONNECT_TIMEOUT: 'Die Verbindung zum Inferenzdienst hat zu lange gedauert.',
  PROVIDER_HEADER_TIMEOUT: 'Der Inferenzdienst hat zu lange für den Antwortbeginn gebraucht.',
  PROVIDER_IDLE_TIMEOUT: 'Der Inferenzdienst hat zu lange keine Antwortdaten gesendet.',
  PROVIDER_TOTAL_TIMEOUT: 'Die maximale Laufzeit beim Inferenzdienst ist abgelaufen.',
  AGENT_CALLBACK_TIMEOUT: 'Das Zeitbudget des Modellaufrufs im Agent-Run ist abgelaufen.',
  AGENT_RUN_TIMEOUT: 'Das Gesamtzeitbudget des Agent-Runs ist abgelaufen.',
  AGENT_MODEL_QUEUE_TIMEOUT: 'Der Modellauftrag hat bis zum Ende seiner Wartefrist keine Ressourcen erhalten.',
  AGENT_MODEL_TIMEOUT: 'Das Ausführungsbudget des Modellauftrags ist abgelaufen.',
  AGENT_MODEL_CANCELLED: 'Der Modellauftrag wurde abgebrochen.',
  AGENT_MODEL_INTERRUPTED: 'Der Zustand des Modellauftrags konnte nach der Unterbrechung nicht geklärt werden.',
  AGENT_MODEL_FAILED: 'Der Modellauftrag ist fehlgeschlagen.',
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
