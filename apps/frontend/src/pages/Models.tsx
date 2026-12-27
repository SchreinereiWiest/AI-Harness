import { RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import type { InferenceOption, ModelDeployment } from '@ai-harness/shared'
import { api } from '../api'
import { bytes } from '../components/computeFormatting'
import { ServiceFacts } from '../components/ComputeStatus'
import { EmptyState, ErrorState, LoadingState } from '../components/States'
import { usePolling } from '../hooks/usePolling'

const loadLabels: Record<ModelDeployment['loadState'], string> = {
  loaded: 'Geladen', unloaded: 'Nicht geladen', unknown: 'Ladezustand unbekannt',
}

function ModelDetails({ model, option }: { model: ModelDeployment; option?: InferenceOption }) {
  return (
    <details className="model-row">
      <summary>
        <span className="model-name">{model.name}</span>
        <span className={`status status-${model.loadState === 'loaded' ? 'up' : 'unknown'}`}>
          {loadLabels[model.loadState]}
        </span>
      </summary>
      <dl className="fact-grid">
        <div><dt>Installiert</dt><dd>{model.installed === null ? 'Unbekannt' : model.installed ? 'Ja' : 'Nein'}</dd></div>
        <div><dt>Größe auf Datenträger</dt><dd>{bytes(model.diskBytes)}</dd></div>
        <div><dt>VRAM laut Modell-Backend</dt><dd>{bytes(model.vramBytes)}</dd></div>
        <div><dt>Kontextlänge</dt><dd>{model.contextLength?.toLocaleString('de-DE') ?? 'N/A'}</dd></div>
        <div><dt>Familie</dt><dd>{model.family ?? 'N/A'}</dd></div>
        <div><dt>Quantisierung</dt><dd>{model.quantization ?? 'N/A'}</dd></div>
        <div><dt>Fähigkeiten</dt><dd>{model.capabilities?.join(', ') || 'N/A'}</dd></div>
        <div><dt>Digest</dt><dd>{model.digest ?? 'N/A'}</dd></div>
        <div><dt>Inferenz</dt><dd>{option?.available ? 'Ausführbar' : option?.policy ? 'Derzeit nicht ausführbar' : 'Nicht freigegeben'}</dd></div>
        <div><dt>VRAM-Schätzung</dt><dd>{option?.policy?.memoryMiB ? `${option.policy.memoryMiB} MiB` : 'N/A'}</dd></div>
      </dl>
      {option?.policy && <Link className="text-link" to={`/admin/playground?${new URLSearchParams({
        node: option.model.nodeId, model: option.model.name,
      })}`}>Im Assistant öffnen</Link>}
    </details>
  )
}

export function Models() {
  const [nodeFilter, setNodeFilter] = useState('')
  const [search, setSearch] = useState('')
  const [loadFilter, setLoadFilter] = useState('')
  const { data, error, loading, refresh } = usePolling(api.models, 5000)
  const { data: options } = usePolling(api.inferenceOptions, 8000)
  const inferenceKey = (node: string, model: string) => JSON.stringify([node, model])
  const policies = new Map(options?.map((option) => [inferenceKey(option.model.nodeId, option.model.name), option]))
  const searchTerm = search.trim().toLocaleLowerCase('de-DE')
  const hasModelFilter = Boolean(loadFilter || searchTerm)
  const groups = data?.filter(({ node }) => !nodeFilter || node.id === nodeFilter).map((group) => ({
    ...group,
    models: group.models.filter((model) =>
      (!loadFilter || model.loadState === loadFilter) && model.name.toLocaleLowerCase('de-DE').includes(searchTerm)),
  })).filter((group) => !hasModelFilter || group.models.length > 0)

  return (
    <>
      <div className="page-heading heading-with-action">
        <h1>Modelle</h1>
        <button className="button secondary" disabled={loading} onClick={refresh}>
          <RefreshCw size={16} aria-hidden /> Aktualisieren
        </button>
      </div>
      {error && <ErrorState error={error.cause} retry={refresh} />}
      {!data && !error && <LoadingState />}
      {data && data.length > 0 && (
        <div className="panel filter-bar">
          <label>Modellname<input type="search" value={search} onChange={(event) => setSearch(event.currentTarget.value)} /></label>
          <label>Compute-Node
            <select value={nodeFilter} onChange={(event) => setNodeFilter(event.currentTarget.value)}>
              <option value="">Alle Nodes</option>
              {data.map(({ node }) => <option key={node.id} value={node.id}>{node.name}</option>)}
            </select>
          </label>
          <label>Ladezustand
            <select value={loadFilter} onChange={(event) => setLoadFilter(event.currentTarget.value)}>
              <option value="">Alle Zustände</option>
              {Object.entries(loadLabels).map(([state, label]) => <option key={state} value={state}>{label}</option>)}
            </select>
          </label>
        </div>
      )}
      {groups?.length === 0 && <EmptyState title={data?.length ? 'Keine passenden Modelle' : 'Keine Compute-Nodes'}>
        {data?.length ? 'Ändere die Filter, um weitere Einträge zu sehen.' : 'Das Modellinventar wird pro registrierter Node erfasst.'}
      </EmptyState>}
      <div className="node-list">
        {groups?.map(({ node, catalog, running, models }) => (
          <section className="panel node-panel" key={node.id}>
            <h2>{node.name}</h2>
            <div className="service-grid">
              <ServiceFacts title="Installierte Modelle" check={catalog} />
              <ServiceFacts title="Geladene Modelle" check={running} />
            </div>
            {models.length === 0 && <p>{catalog.state === 'reachable' && running.state === 'reachable' && !catalog.stale && !running.stale
              ? 'Auf dieser Node wurden keine Modelle gemeldet.' : 'Für diese Node liegen keine Modelldaten vor.'}</p>}
            {models.map((model) => <ModelDetails key={JSON.stringify([model.name, model.digest, model.installed])} model={model} option={policies.get(inferenceKey(node.id, model.name))} />)}
          </section>
        ))}
      </div>
    </>
  )
}
