import { AgentRuntime } from './Agents'
import { RefreshCw } from 'lucide-react'
import { Link } from 'react-router-dom'
import { useAuth } from '../auth/context'
import { reasonText } from '../components/inferenceLabels'
import type { GpuReading, GpuSensors } from '@ai-harness/shared'
import { api } from '../api'
import { bytes, formattedTime, quantity } from '../components/computeFormatting'
import { GpuBadge, ServiceFacts } from '../components/ComputeStatus'
import { EmptyState, ErrorState, LoadingState } from '../components/States'
import { usePolling } from '../hooks/usePolling'

const gpuReadingLabels: Record<GpuReading['state'], string> = {
  available: 'Messdaten verfügbar',
  faulted: 'GPU-Fehler gemeldet',
  unknown: 'Messdaten unvollständig',
  missing: 'GPU fehlt in der aktuellen Messung',
}

const sensorLabels: Record<keyof GpuSensors, string> = {
  utilizationPercent: 'GPU-Auslastung',
  memoryUsedBytes: 'VRAM verwendet',
  memoryTotalBytes: 'VRAM gesamt',
  memoryFreeBytes: 'VRAM frei',
  coreTemperatureC: 'GPU-Temperatur',
  memoryTemperatureC: 'VRAM-Temperatur',
  hotspotTemperatureC: 'Hotspot',
  powerWatts: 'Leistungsaufnahme',
  powerLimitWatts: 'Leistungslimit',
  fanPercent: 'Lüfter',
  coreClockHz: 'GPU-Takt',
  memoryClockHz: 'Speichertakt',
  recoveryAction: 'Recovery-Code',
}

function Meter({ label, value, percent }: { label: string; value: string; percent: number | null }) {
  return (
    <div className="gpu-meter">
      <div><span>{label}</span><strong>{value}</strong></div>
      {percent !== null && <progress aria-label={label} value={percent} max={100} />}
    </div>
  )
}

function GpuCard({ gpu }: { gpu: GpuReading }) {
  const vramPercent = gpu.memoryTotalBytes && gpu.memoryUsedBytes !== null
    ? gpu.memoryUsedBytes / gpu.memoryTotalBytes * 100 : null

  return (
    <article className="sensor-card">
      <div className="section-title">
        <h3>{gpu.name ?? gpu.uuid}</h3>
        <span className={`status status-${gpu.state === 'faulted' || gpu.state === 'missing' ? 'down'
          : gpu.state === 'available' && !gpu.stale ? 'up' : 'unknown'}`}>
          {gpu.stale && gpu.state === 'available' ? 'Veraltete Messwerte' : gpuReadingLabels[gpu.state]}
        </span>
      </div>
      <p className="sample-time">{gpu.stale ? 'Letzter bekannter Messwert' : 'Gemessen'} {formattedTime(gpu.measuredAt)}</p>
      {gpu.inconsistentFields.length > 0 &&
        <p>Widersprüchliche Messwerte für {gpu.inconsistentFields.map((field) => sensorLabels[field]).join(', ')}.</p>}
      <Meter label="GPU-Auslastung" value={quantity(gpu.utilizationPercent, '%')} percent={gpu.utilizationPercent} />
      <Meter label="VRAM verwendet / gesamt" value={`${bytes(gpu.memoryUsedBytes)} / ${bytes(gpu.memoryTotalBytes)}`} percent={vramPercent} />
      <dl className="fact-grid">
        <div><dt>VRAM frei</dt><dd>{bytes(gpu.memoryFreeBytes)}</dd></div>
        <div><dt>GPU-Temperatur</dt><dd>{quantity(gpu.coreTemperatureC, '°C')}</dd></div>
        <div><dt>Leistungsaufnahme</dt><dd>{quantity(gpu.powerWatts, 'W')}</dd></div>
        <div><dt>Leistungslimit</dt><dd>{quantity(gpu.powerLimitWatts, 'W')}</dd></div>
      </dl>
      <details>
        <summary>Weitere Sensoren</summary>
        <dl className="fact-grid">
          <div><dt>UUID</dt><dd>{gpu.uuid}</dd></div>
          <div><dt>PCIe-Bus-ID</dt><dd>{gpu.pciBusId ?? 'N/A'}</dd></div>
          <div><dt>Lüfter</dt><dd>{quantity(gpu.fanPercent, '%')}</dd></div>
          <div><dt>GPU-Takt</dt><dd>{quantity(gpu.coreClockHz === null ? null : gpu.coreClockHz / 1e6, 'MHz')}</dd></div>
          <div><dt>Speichertakt</dt><dd>{quantity(gpu.memoryClockHz === null ? null : gpu.memoryClockHz / 1e6, 'MHz')}</dd></div>
          <div><dt>Hotspot</dt><dd>{quantity(gpu.hotspotTemperatureC, '°C')}</dd></div>
          <div><dt>VRAM-Temperatur</dt><dd>{quantity(gpu.memoryTemperatureC, '°C')}</dd></div>
          <div><dt>Throttling</dt><dd>{gpu.throttleReasons?.join(', ') || (gpu.throttleReasons ? 'Keine aktiven Gründe' : 'N/A')}</dd></div>
          <div><dt>Letzter gemeldeter XID</dt><dd>{gpu.xidCode ?? 'N/A'}</dd></div>
          <div><dt>Recovery-Code</dt><dd>{gpu.recoveryAction ?? 'N/A'}</dd></div>
        </dl>
      </details>
    </article>
  )
}

export function Compute() {
  const { data, error, loading, refresh } = usePolling(api.compute, 5000)
  const { data: inference } = usePolling(api.inferenceOverview, 7000)
  const { session } = useAuth()
  const byId = new Map(inference?.nodes.map((node) => [node.id, node]))

  return (
    <>
      <div className="page-heading heading-with-action">
        <h1>Compute</h1>
        <button className="button secondary" onClick={refresh} disabled={loading}>
          <RefreshCw size={16} aria-hidden /> Aktualisieren
        </button>
      </div>
      <AgentRuntime />
      {error && <ErrorState error={error.cause} retry={refresh} />}
      {!data && !error && <LoadingState />}
      {data?.length === 0 && <EmptyState title="Keine Compute-Nodes">Registrierte Nodes erscheinen hier mit ihrer Telemetrie.</EmptyState>}
      <div className="node-list">
        {data?.map((node) => {
          const scheduling = byId.get(node.id)
          return (
            <section className="panel node-panel" key={node.id}>
              <div className="section-title">
                <h2>{node.name}</h2>
                <GpuBadge state={node.gpuState} />
              </div>
              <div className="service-grid">
                <ServiceFacts title={`Ollama${node.backendVersion ? ` ${node.backendVersion}` : ''}`} check={node.ollama} />
                <ServiceFacts title="GPU-Exporter" check={node.telemetry} />
              </div>
              {scheduling && <div className="response-panel">
                <h3>Inferenz {scheduling.enabled ? 'aktiv' : 'deaktiviert'}{scheduling.drain ? ' · Wartung' : ''}</h3>
                <p>{scheduling.running} / {scheduling.slots} laufend · {scheduling.waiting} wartend mit dieser Node als Referenz · {scheduling.reservedMiB} MiB reserviert</p>
                {scheduling.reason && <p>{reasonText(scheduling.reason)}</p>}
                {scheduling.lastDecision && <p>Letzte Routingentscheidung · {reasonText(scheduling.lastDecision)}</p>}
                {session.status === 'authenticated' && session.user.role === 'ADMIN' &&
                  <Link to="/integrationen" className="text-link">Wartung und Kapazität verwalten</Link>}
              </div>}
              {node.gpus.length > 0 && (
                <div className="gpu-grid">
                  {node.gpus.map((gpu) => <GpuCard key={gpu.uuid} gpu={gpu} />)}
                </div>
              )}
            </section>
          )
        })}
      </div>
    </>
  )
}
