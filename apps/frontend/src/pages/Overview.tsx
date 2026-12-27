import { AgentRuntime } from './Agents'
import { Link } from 'react-router-dom'
import { usePolling } from '../hooks/usePolling'
import { Database, RefreshCw, Server } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import type { HealthResponse, ReadinessResponse } from '@ai-harness/shared'
import { api } from '../api'
import { ComputeOverview } from '../components/ComputeOverview'
import { ErrorState, LoadingState } from '../components/States'

type Status = 'up' | 'down' | 'unknown'
const labels: Record<Status, string> = { up: 'Erreichbar', down: 'Nicht erreichbar', unknown: 'Unbekannt' }

function StatusCard({ title, status, icon, children }: {
  title: string; status: Status; icon: ReactNode; children: ReactNode
}) {
  return (
    <section className="panel status-card">
      <div className="status-card-top">
        <span className="status-icon">{icon}</span>
        <span className={`status status-${status}`}>{labels[status]}</span>
      </div>
      <h2>{title}</h2>
      <p>{children}</p>
    </section>
  )
}

type Checks = [PromiseSettledResult<HealthResponse>, PromiseSettledResult<ReadinessResponse>]

export function Overview() {
  const { data: inference } = usePolling(api.inferenceOverview, 7000)
  const [attempt, setAttempt] = useState(0)
  const [checks, setChecks] = useState<Checks>()

  useEffect(() => {
    const controller = new AbortController()
    Promise.allSettled([api.health(controller.signal), api.readiness(controller.signal)]).then((result) => {
      if (!controller.signal.aborted) setChecks(result)
    })
    return () => controller.abort()
  }, [attempt])

  function refresh() {
    setChecks(undefined)
    setAttempt((previous) => previous + 1)
  }

  const [health, readiness] = checks ?? []

  return (
    <>
      <div className="page-heading heading-with-action">
        <div>
          <h1>Übersicht</h1>
          <p>Verbindungsstatus der Anwendung</p>
        </div>
        <button className="button secondary" disabled={!checks} onClick={refresh}>
          <RefreshCw size={16} aria-hidden />
          Aktualisieren
        </button>
      </div>
      <AgentRuntime />
      {!checks && <LoadingState label="Verbindungen werden geprüft …" />}
      {health && readiness && (
        <div className="status-grid">
          <StatusCard title="Backend" status={health.status === 'fulfilled' ? 'up' : 'down'}
            icon={<Server size={21} aria-hidden />}>
            {health.status === 'fulfilled'
              ? `Geprüft um ${new Date(health.value.timestamp).toLocaleTimeString('de-DE')}`
              : 'Der Health-Endpunkt antwortet nicht erfolgreich.'}
          </StatusCard>
          <StatusCard title="Datenbank" status={readiness.status === 'fulfilled' ? readiness.value.checks.database : 'unknown'}
            icon={<Database size={21} aria-hidden />}>
            {readiness.status === 'fulfilled' ? 'PostgreSQL über Prisma' : 'Der Datenbankstatus konnte nicht abgefragt werden.'}
          </StatusCard>
        </div>
      )}
      {readiness?.status === 'rejected' && <ErrorState error={readiness.reason} retry={refresh} />}
      <ComputeOverview />
      <section className="panel node-panel overview-compute">
        <div className="section-title"><h2>Inferenzaufträge</h2><Link to="/admin/aufgaben" className="text-link">Aufgaben öffnen</Link></div>
        {inference && <dl className="kpi-grid">
          <div><dt>Laufend</dt><dd>{inference.running}</dd></div>
          <div><dt>Wartend</dt><dd>{inference.waiting}</dd></div>
          <div><dt>Abgeschlossen</dt><dd>{inference.finished}</dd></div>
          <div><dt>Fehler</dt><dd>{inference.errors}</dd></div>
          <div><dt>Verfügbare Inferenz-Nodes</dt><dd>{inference.nodes.filter((node) => node.admissible).length}</dd></div>
        </dl>}
      </section>
    </>
  )
}
