import { Link } from 'react-router-dom'
import { api } from '../api'
import { usePolling } from '../hooks/usePolling'
import { ErrorState, LoadingState } from './States'

async function overview(signal: AbortSignal) {
  const [nodes, inventories] = await Promise.all([api.compute(signal), api.models(signal)])
  return { nodes, inventories }
}

export function ComputeOverview() {
  const { data, error, refresh } = usePolling(overview, 5000)
  const nodes = data?.nodes ?? []
  const enabled = nodes.filter((node) => node.enabled)
  const reachable = enabled.filter((node) => node.ollama.state === 'reachable' && !node.ollama.stale)
  const gpus = enabled.flatMap((node) => node.gpus.filter((gpu) => !gpu.stale && gpu.state === 'available'))
  const inventories = data?.inventories.filter(({ catalog, node }) => node.enabled &&
    catalog.state === 'reachable' && !catalog.stale) ?? []
  const models = inventories.flatMap((inventory) => inventory.models.filter((model) => model.installed === true))
  const warnings = enabled.filter((node) =>
    [node.ollama, node.telemetry].some(({ state, stale }) =>
      stale || ['unreachable', 'timeout', 'unauthorized', 'invalid_response', 'blocked'].includes(state)) ||
    ['degraded', 'missing', 'unavailable', 'stale'].includes(node.gpuState))

  return (
    <section className="panel node-panel overview-compute">
      <div className="section-title">
        <h2>Compute und Modelle</h2>
        <div className="action-row">
          <Link className="text-link" to="/compute">Compute öffnen</Link>
          <Link className="text-link" to="/modelle">Modelle öffnen</Link>
        </div>
      </div>
      {error && <ErrorState error={error.cause} retry={refresh} />}
      {!data && !error && <LoadingState />}
      {data && (
        <dl className="kpi-grid">
          <div><dt>Registrierte Nodes</dt><dd>{nodes.length}</dd></div>
          <div><dt>Ollama erreichbar</dt><dd>{reachable.length} / {enabled.length}</dd></div>
          <div><dt>Verfügbare GPUs</dt><dd>{!enabled.length || enabled.some((node) =>
            ['available', 'degraded', 'missing'].includes(node.gpuState)) ? gpus.length : '—'}</dd></div>
          <div><dt>Erfasste Modelle</dt><dd>{inventories.length || !enabled.length ? models.length : '—'}</dd></div>
          <div><dt>Nodes mit Warnungen</dt><dd>{warnings.length}</dd></div>
        </dl>
      )}
    </section>
  )
}
