import { useCallback, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import type { JobView } from '@ai-harness/shared'
import { api } from '../api'
import { formattedTime } from '../components/computeFormatting'
import { EmptyState, ErrorState, LoadingState } from '../components/States'
import { JobDetails } from '../components/JobDetails'
import { jobLabels, reasonText, seconds } from '../components/inferenceLabels'
import { usePolling } from '../hooks/usePolling'
import { activeJob } from '../hooks/useJobStream'

import { AgentRunDetails } from '../components/AgentRuns'
import { agentLabels } from '../components/agentLabels'

export function Tasks() {
  const { data: runs, error: runError } = usePolling(api.agentRuns, 3500)
  const [query, setQuery] = useSearchParams()
  const expanded = query.get('job')
  const selectedRun = query.get('run')
  const type = query.get('type') ?? ''
  const [agent, setAgent] = useState('')
  function select(kind: 'job' | 'run', id?: string) {
    const next = new URLSearchParams(query)
    next.delete('job')
    next.delete('run')
    if (id) next.set(kind, id)
    setQuery(next)
  }
  const setExpanded = (id?: string) => select('job', id)
  const { data: jobs, error, refresh } = usePolling(api.inferenceJobs, 2500)
  const { data: overview } = usePolling(api.inferenceOverview, 7000)
  const [status, setStatus] = useState('')
  const [node, setNode] = useState('')
  const [model, setModel] = useState('')
  const [busy, setBusy] = useState<string>()
  const [actionError, setActionError] = useState<{ error: unknown }>()
  const [notice, setNotice] = useState<string>()
  const keys = useRef(new Map<string, string>())

  async function act(job: JobView, action: 'cancel' | 'retry' | 'delete') {
    setBusy(job.id)
    setActionError(undefined)
    setNotice(undefined)
    try {
      if (action === 'cancel') await api.cancelJob(job.id)
      if (action === 'delete') {
        await api.eraseJob(job.id)
        setNotice('Eingaben und Ausgabe gelöscht.')
      }
      if (action === 'retry') {
        const key = keys.current.get(job.id) ?? crypto.randomUUID()
        keys.current.set(job.id, key)
        const replacement = await api.retryJob(job.id, key)
        keys.current.delete(job.id)
        setExpanded(replacement.id)
        setNotice('Neuer Auftrag eingereiht.')
      }
      refresh()
    } catch (error) {
      setActionError({ error })
    } finally {
      setBusy(undefined)
    }
  }

  const search = model.trim().toLocaleLowerCase('de-DE')
  const linked = new Set(runs?.flatMap((run) => run.steps.map((step) => step.jobId)))
  const rows = jobs?.filter((job) => (type === 'inference' || !linked.has(job.id)) && (!status || job.status === status) &&
    (!node || job.assignedNodeId === node || job.model.nodeId === node) &&
    (!search || job.model.name.toLocaleLowerCase('de-DE').includes(search)))

  return <>
    <div className="page-heading heading-with-action">
      <h1>Aufgaben</h1>
      <Link to="/assistant" className="text-link">Assistant öffnen</Link>
    </div>
    {(error || actionError) && <ErrorState error={actionError?.error ?? error?.cause} retry={error ? refresh : undefined} />}
    {notice && <p role="status">{notice}</p>}
    <div className="panel filter-bar">
      <label>Aufgabentyp<select value={type} onChange={(event) => {
        const next = new URLSearchParams(query)
        if (event.currentTarget.value) next.set('type', event.currentTarget.value)
        else next.delete('type')
        next.delete('session')
        setQuery(next)
      }}>
        <option value="">Alle Typen</option><option value="inference">Inferenz</option><option value="agents">Agent</option>
      </select></label>
      <label>Agent<select value={agent} onChange={(event) => setAgent(event.currentTarget.value)}>
        <option value="">Alle Agents</option>
        {[...new Map(runs?.map((row) => [row.agentId, row.agentName]))].map(([id, name]) =>
          <option key={id} value={id}>{name}</option>)}
      </select></label>
      <label>Status<select value={status} onChange={(event) => setStatus(event.currentTarget.value)}>
        <option value="">Alle Status</option>
        {Object.entries({ ...agentLabels, ...jobLabels }).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label>Compute-Node<select value={node} onChange={(event) => setNode(event.currentTarget.value)}>
        <option value="">Alle Nodes</option>
        {overview?.nodes.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
      </select></label>
      <label>Modell<input type="search" value={model} onChange={(event) => setModel(event.currentTarget.value)} /></label>
    </div>
    {runError && <ErrorState error={runError.cause} />}
    {selectedRun && <AgentRunDetails key={selectedRun} id={selectedRun} onRetry={(id) => select('run', id)} />}
    {expanded && (!rows?.some((job) => job.id === expanded) || type === 'agents') &&
      <LinkedJob key={expanded} id={expanded} />}
    <div className="node-list">
      {type !== 'inference' && runs?.filter((run) => (!status || run.status === status) &&
        (!agent || run.agentId === agent) && (!query.get('session') || run.sessionId === query.get('session'))).map((run) =>
        <section key={run.id} className="panel node-panel">
          <div className="section-title"><h2>{run.agentName}</h2><span className="status status-unknown">{agentLabels[run.status]}</span></div>
          <p>Agent · {formattedTime(run.createdAt)}</p>
          <button type="button" className="button secondary" onClick={() => select('run', selectedRun === run.id ? undefined : run.id)}
            aria-expanded={selectedRun === run.id}>Details</button>
        </section>)}
    </div>
    {!jobs && !error && <LoadingState />}
    {rows?.length === 0 && !runs?.length && <EmptyState title="Keine passenden Aufträge">Neue Inferenzaufträge werden im Assistant gestartet.</EmptyState>}
    <div className="node-list">
      {type !== 'agents' && rows?.map((job) => <section key={job.id} className="panel node-panel">
        <div className="section-title">
          <h2>{job.model.name}</h2>
          <span className="status status-unknown">{jobLabels[job.status]}</span>
        </div>
        <p>{job.kind === 'CHAT' ? 'Chat' : 'Embedding'} · {job.priority === 'INTERACTIVE' ? 'Interaktiv' : 'Normal'} · {job.assignedNodeName ?? 'Node ausstehend'}</p>
        <p>{formattedTime(job.createdAt)} · Wartedauer {seconds(job.usage.queueMs)} · Laufzeit {seconds(job.usage.runtimeMs)}</p>
        {job.reason && <p>{reasonText(job.reason)}</p>}
        <div className="action-row">
          <button type="button" className="button secondary" onClick={() => setExpanded(expanded === job.id ? undefined : job.id)}
            aria-expanded={expanded === job.id}>Details</button>
          {job.own && <Link className="text-link" to={`/assistant?job=${job.id}`}>Ausgabe öffnen</Link>}
          {job.agentRunId && <Link className="text-link" to={'/aufgaben?run=' + job.agentRunId}>Agent-Auftrag öffnen</Link>}
          {activeJob(job.status) && job.status !== 'CANCEL_REQUESTED' &&
            <button type="button" className="button secondary" disabled={Boolean(busy)} onClick={() => void act(job, 'cancel')}>Abbrechen</button>}
          {job.canRetry && <>
            <button type="button" className="button secondary" disabled={Boolean(busy)} onClick={() => void act(job, 'retry')}>Erneut einreihen</button>
            <button type="button" className="button secondary" disabled={Boolean(busy)} onClick={() => {
              if (window.confirm('Eingaben und Ausgabe dieses Auftrags löschen?')) void act(job, 'delete')
            }}>Inhalt löschen</button>
          </>}
        </div>
        {expanded === job.id && <div className="response-panel">
          <JobDetails job={job} />
          <ol className="job-events">
            {job.events.map((event, index) => <li key={index}>{formattedTime(event.at)} · {jobLabels[event.status]}
              {event.reason ? ` · ${reasonText(event.reason)}` : ''}</li>)}
          </ol>
        </div>}
      </section>)}
    </div>
  </>
}

function LinkedJob({ id }: { id: string }) {
  const load = useCallback((signal: AbortSignal) => api.job(id, signal), [id])
  const { data, error } = usePolling(load, 2500)
  if (error) return <ErrorState error={error.cause} />
  if (!data) return <LoadingState />
  return <section className="panel node-panel">
    <h2>{data.model.name}</h2><JobDetails job={data} />
    {data.agentRunId && <Link className="text-link" to={'/aufgaben?run=' + data.agentRunId}>Agent-Auftrag öffnen</Link>}
  </section>
}
