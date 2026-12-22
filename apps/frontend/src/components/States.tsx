import { AlertCircle, CircleDashed, LoaderCircle } from 'lucide-react'
import type { ReactNode } from 'react'
import { ApiError } from '../api'

const errorMessages: Record<string, string> = {
  INVALID_LOGIN: 'Prüfe deine E-Mail-Adresse und dein Passwort.',
  INVALID_CREDENTIALS: 'E-Mail-Adresse oder Passwort ist falsch.',
  SESSION_REQUIRED: 'Deine Sitzung ist abgelaufen. Melde dich erneut an.',
  ROLE_REQUIRED: 'Dieser Bereich ist für Administratoren vorgesehen.',
  TOO_MANY_ATTEMPTS: 'Zu viele Anmeldeversuche. Versuche es später erneut.',
  DATABASE_UNAVAILABLE: 'Die Datenbank ist gerade nicht erreichbar.',
  ORIGIN_FORBIDDEN: 'Die aufgerufene Adresse stimmt nicht mit der konfigurierten Anwendungsadresse überein.',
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
