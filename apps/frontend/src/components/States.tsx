import { AlertCircle, CircleDashed, LoaderCircle } from 'lucide-react'
import type { ReactNode } from 'react'
import { ApiError } from '../api'

const errorMessages: Record<string, string> = {
  OFFLINE: 'Offline. Die Änderung wurde nicht gesendet.',
  ARTIFACT_STORAGE_UNAVAILABLE: 'Der private Dateispeicher ist gerade nicht verfügbar.',
  ARTIFACT_IMAGE_INVALID: 'Das Bild muss ein gültiges PNG mit höchstens 4 MiB und maximal 2048 Pixeln pro Seite sein.',
  RENDER_UNAVAILABLE: 'Der lokale Render-Workflow ist gerade nicht freigegeben.',
  APP_CP_APPROVAL_REQUIRED: 'Der aktuelle Entwurf braucht die Freigabe durch eine andere berechtigte Person in Carpenters.',
  ASSISTANT_CONTEXT_AMBIGUOUS: 'Mehrere Anwendungsbereiche passen zur Anfrage. Wähle bitte ein Profil.',
  ASSISTANT_APP_UNAVAILABLE: 'Für diesen Anwendungsbereich sind derzeit keine Funktionen freigegeben.',
  ASSISTANT_CLARIFY: 'Bitte formuliere die Anfrage ohne Zugangsdaten oder externe Weitergabe.',
  ASSISTANT_ROUTE_UNAVAILABLE: 'Für Profil, Modus und Ausgabelimit gibt es keine freigegebene lokale Route.',
  CHAT_CONTEXT_LIMIT: 'Der Verlauf passt mit diesem Ausgabelimit nicht ins Kontextfenster. Wähle unter Parameter „Nur neue Nachricht verwenden“ oder reduziere das Ausgabelimit.',
  INVALID_ASSISTANT_PROFILE: 'Prüfe Profilkennung, Modi, System-Prompt und Ausgabelimits.',
  PROFILE_CHANGED: 'Das Profil wurde inzwischen geändert. Lade die aktuelle Version.',
  RESULT_NOT_FOUND: 'Dieses Ergebnis ist für dein Konto nicht verfügbar.',
  INVALID_ARTIFACT: 'Format oder Inhalt des Ergebnisses ist ungültig.',
  ARTIFACT_CHANGED: 'Für dieses Ergebnis liegt eine andere Version vor.',
  SPEECH_UNAVAILABLE: 'Die lokale Sprachfunktion ist gerade nicht verfügbar.',
  SPEECH_BUSY: 'Die Sprachfunktion verarbeitet bereits einen Auftrag.',
  SPEECH_SILENCE: 'Es wurde keine verständliche Sprache erkannt.',
  SPEECH_TOO_LARGE: 'Die Aufnahme überschreitet das Zeit- oder Größenlimit.',
  SPEECH_INVALID_WAV: 'Der Browser hat ein ungültiges Audioformat geliefert.',
  SPEECH_TIMEOUT: 'Die Sprachoperation hat ihr Zeitlimit erreicht.',
  VOICE_ALREADY_PROCESSED: 'Diese Aufnahme wurde bereits verarbeitet. Starte bei Bedarf eine neue Aufnahme.',
  CONVERSATION_NOT_FOUND: 'Dieser Chat ist für dein Konto nicht verfügbar.',
  CHAT_RATE_LIMIT: 'Zu viele Chat-Aktionen. Versuche es in einer Minute erneut.',
  CHAT_BUSY: 'In diesem Chat läuft bereits eine Aufgabe. Warte auf den Abschluss oder brich sie ab.',
  CHAT_ARCHIVED: 'Stelle den Chat wieder her, um ihn fortzusetzen.',
  CHAT_ACTION_UNAVAILABLE: 'Dieser Aufruf ist für die gewählte Nachricht gerade nicht verfügbar.',
  CHAT_MODEL_UNAVAILABLE: 'Für den Schnellmodus ist derzeit kein Modell freigegeben.',
  CHAT_MESSAGE_TOO_LONG: 'Die Nachricht überschreitet das Limit des gewählten Modus.',
  INVALID_CHAT_INPUT: 'Prüfe die Chat-Eingabe und ihre Länge.',
  INVALID_TASK_FILTER: 'Ein Auftragsfilter ist ungültig.',
  FORBIDDEN: 'Dein Konto hat keinen Zugriff auf diese Ansicht.',
  AGENT_UNAVAILABLE: 'Agent-Runtime und Modell-Gateway sind noch nicht freigegeben.',
  AGENT_NOT_FOUND: 'Dieser Agent-Auftrag ist für dein Konto nicht verfügbar.',
  AGENT_QUEUE_FULL: 'Die Sitzung ist belegt oder die Agent-Warteschlange ist voll.',
  AGENT_SESSION_INTERRUPTED: 'Der letzte Lauf ist unklar. Für weitere Aufträge ist eine neue Sitzung nötig.',
  AGENT_APPROVAL_EXPIRED: 'Diese Werkzeugfreigabe ist abgelaufen oder wurde bereits entschieden.',
  AGENT_CHILD_ACTIVE: 'Ein Modellauftrag ist noch aktiv.',
  INVALID_INFERENCE_INPUT: 'Prüfe Aufgabentyp, Eingabelänge, Kontext und Ausgabelimit.',
  INFERENCE_QUEUE_FULL: 'Die Warteschlange ist voll. Warte, bis Aufträge abgeschlossen sind.',
  IDEMPOTENCY_CONFLICT: 'Dieser Auftragsschlüssel wurde bereits verwendet.',
  MODEL_NOT_ELIGIBLE: 'Modell, Aufgabentyp oder Parameter sind für die Node nicht freigegeben.',
  INFERENCE_TARGET_BLOCKED: 'Der HTTPS-Endpunkt benötigt eine eigene Freigabe mit serverseitiger Secret-Referenz.',
  INFERENCE_STREAM_LIMIT: 'Für dieses Konto sind bereits mehrere Auftragsansichten geöffnet.',
  INFERENCE_ACTIVE: 'Der Auftrag ist noch aktiv.',
  INFERENCE_RETRY_UNAVAILABLE: 'Die ursprüngliche Eingabe ist für einen erneuten Auftrag nicht verfügbar.',
  RECONCILIATION_BLOCKED: 'Für den Abgleich brauchst du eine Node in Wartung mit frischen Messwerten im Leerlauf.',
  INFERENCE_JOB_NOT_FOUND: 'Dieser Auftrag ist für dein Konto nicht verfügbar.',
  INVALID_LOGIN: 'Prüfe deine E-Mail-Adresse und dein Passwort.',
  INVALID_CREDENTIALS: 'E-Mail-Adresse oder Passwort ist falsch.',
  SESSION_REQUIRED: 'Deine Sitzung ist abgelaufen. Melde dich erneut an.',
  ROLE_REQUIRED: 'Dieser Bereich ist für Administratoren vorgesehen.',
  REAUTH_REQUIRED: 'Bestätige die Aktion mit deinem aktuellen Passwort.',
  SECURITY_INPUT_INVALID: 'Prüfe Endpunkt, Betreiberzone, Diensttyp und die eingetragenen Vertragsdaten.',
  SECURITY_REVISION_CHANGED: 'Die Konfiguration wurde geändert oder eine Voraussetzung fehlt. Prüfe Revision, Teststatus und laufende Aufträge.',
  SECURITY_BOOTSTRAP_UNAVAILABLE: 'Installationsbindung, Schlüsselring oder Zertifikatsdienst sind nicht verfügbar.',
  SERVICE_REVOKED: 'Diese Dienstidentität wurde widerrufen.',
  PAIRING_DENIED: 'Die Gegenstelle hat die Kopplung nicht bestätigt oder der Kopplungscode ist abgelaufen.',
  TOO_MANY_ATTEMPTS: 'Zu viele Anmeldeversuche. Versuche es später erneut.',
  DATABASE_UNAVAILABLE: 'Die Datenbank ist gerade nicht erreichbar.',
  ORIGIN_FORBIDDEN: 'Die aufgerufene Adresse stimmt nicht mit der konfigurierten Anwendungsadresse überein.',
  INVALID_COMPUTE_NODE: 'Prüfe den Namen und die Endpunkte der Compute-Node.',
  COMPUTE_TARGET_BLOCKED: 'Die konfigurierten Endpunkte benötigen eine Betreiberfreigabe in der Allowlist.',
  COMPUTE_NODE_CHANGED: 'Die Node wurde parallel geändert. Lade die Verwaltung neu und versuche es erneut.',
  COMPUTE_NODE_DISABLED: 'Aktiviere die Node vor dem Verbindungstest.',
  COMPUTE_NODE_NOT_FOUND: 'Diese Node ist nicht mehr in der Registry vorhanden.',
}

export function ErrorState({ error, retry }: { error: unknown; retry?: () => void }) {
  const issue = error instanceof ApiError ? error : undefined
  return (
    <div className="feedback feedback-error" role="alert">
      <AlertCircle aria-hidden size={19} />
      <div>
        <p>{(issue && errorMessages[issue.code]) ?? 'Die Anfrage ist fehlgeschlagen.'}</p>
        {issue?.requestId && <small>Anfrage-ID {issue.requestId}</small>}
        {retry && <button className="button secondary" onClick={retry}>Erneut versuchen</button>}
      </div>
    </div>
  )
}

export function LoadingState({ label = 'Wird geladen …' }: { label?: string }) {
  return (
    <div className="feedback" role="status">
      <LoaderCircle aria-hidden size={19} className="spinner" />
      <span>{label}</span>
    </div>
  )
}

export function EmptyState({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="panel empty-state">
      <CircleDashed aria-hidden size={28} />
      <h2>{title}</h2>
      <p>{children}</p>
    </section>
  )
}
