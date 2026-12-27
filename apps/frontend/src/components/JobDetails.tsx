import type { JobView } from '@ai-harness/shared'
import { jobLabels, reasonText, seconds } from './inferenceLabels'

export function JobDetails({ job, technical = true }: { job: JobView; technical?: boolean }) {
  const usage = job.usage
  return (
    <section className="panel node-panel">
      <div className="section-title">
        <h2>Auftragsdetails</h2>
        <span className={`status status-${job.status === 'SUCCEEDED' ? 'up' :
          job.status === 'FAILED' || job.status === 'INTERRUPTED' ? 'down' : 'unknown'}`}>{jobLabels[job.status]}</span>
      </div>
      {job.reason && <p role="status">{reasonText(job.reason)}</p>}
      {job.decision && <p>{reasonText(job.decision)}</p>}
      {job.held && <p>Die Node ist bis zum Abgleich durch einen Administrator reserviert.</p>}
      <dl className="fact-grid">
        <div><dt>Modell</dt><dd>{job.model.name}</dd></div>
        {technical && <>
          <div><dt>Modell-Digest</dt><dd>{job.assignedDigest ?? job.model.digest ?? 'N/A'}</dd></div>
          <div><dt>Node</dt><dd>{job.assignedNodeName ?? 'Auswahl ausstehend'}</dd></div>
          <div><dt>Reserviert</dt><dd>{job.reservedMiB === null ? 'N/A' : `${job.reservedMiB} MiB`}</dd></div>
          <div><dt>Priorität</dt><dd>{job.priority === 'INTERACTIVE' ? 'Interaktiv' : 'Normal'}</dd></div>
        </>}
        <div><dt>Wartezeit gesamt</dt><dd>{seconds(usage.queueMs)}</dd></div>
        <div><dt>Ressourcenwartezeit</dt><dd>{seconds(usage.resourceWaitMs ?? null)}</dd></div>
        <div><dt>Laufzeit</dt><dd>{seconds(usage.runtimeMs)}</dd></div>
        <div><dt>Zeit bis zur ersten Ausgabe</dt><dd>{seconds(usage.ttftMs)}</dd></div>
        <div><dt>Backend gesamt</dt><dd>{seconds(usage.providerMs)}</dd></div>
        <div><dt>Modell-Ladezeit</dt><dd>{seconds(usage.loadMs)}</dd></div>
        <div><dt>Eingabe- / Ausgabe-Tokens</dt><dd>{usage.promptTokens ?? 'N/A'} / {usage.outputTokens ?? 'N/A'}</dd></div>
        <div><dt>Prompt-Rate</dt><dd>{usage.promptPerSecond?.toLocaleString('de-DE', { maximumFractionDigits: 1 }) ?? 'N/A'} tok/s</dd></div>
        <div><dt>Ausgaberate</dt><dd>{usage.outputPerSecond?.toLocaleString('de-DE', { maximumFractionDigits: 1 }) ?? 'N/A'} tok/s</dd></div>
      </dl>
    </section>
  )
}
