import { useState } from 'react'
import { Link } from 'react-router-dom'
import type { AgentStepView } from '@ai-harness/shared'
import { api } from '../api'
import { ErrorState } from './States'

export function ApprovalCard({ run, step, now, changed }: { run: string; step: AgentStepView; now: number; changed: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>()
  if (step.approval?.state !== 'PENDING') return null
  const expires = new Date(step.approval.expiresAt)
  const expired = expires.getTime() <= now
  async function decide(accept: boolean) {
    if (busy) return
    setBusy(true)
    setError(undefined)
    try { await api.approveAgent(run, step.id, accept); changed() } catch (cause) { setError(cause) } finally { setBusy(false) }
  }
  return <section className="approval-callout" aria-label="Werkzeugfreigabe">
    <strong>{step.name === 'demo_draft' ? 'Synthetischen Entwurf erstellen' : step.name}</strong>
    <p>Die Freigabe gilt für diesen Entwurf und diesen Auftrag.</p>
    {step.arguments != null && <pre>{JSON.stringify(step.arguments, null, 2)}</pre>}
    <p>{expired ? 'Freigabe abgelaufen' : <>Gültig bis <time dateTime={expires.toISOString()}>{expires.toLocaleString('de-DE')}</time></>}</p>
    <div className="action-row">
      <button className="button primary" disabled={expired || busy} type="button" onClick={() => void decide(true)}>Einmal freigeben</button>
      <button className="button secondary" disabled={expired || busy} type="button" onClick={() => void decide(false)}>Ablehnen</button>
      <Link to={'/aufgaben?run=' + encodeURIComponent(run)} className="text-link">Auftrag öffnen</Link>
    </div>
    {error !== undefined && <ErrorState error={error} />}
  </section>
}
