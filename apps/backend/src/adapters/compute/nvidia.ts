import type { GpuReading, GpuSensors } from '@ai-harness/shared'
import { RemoteFailure, type TargetClient } from './transport.js'

const gauges = {
  utilizationPercent: ['utilization_gpu_ratio'],
  memoryUsedBytes: ['memory_used_bytes'],
  memoryTotalBytes: ['memory_total_bytes'],
  memoryFreeBytes: ['memory_free_bytes'],
  coreTemperatureC: ['temperature_gpu'],
  memoryTemperatureC: ['temperature_memory'],
  hotspotTemperatureC: ['temperature_gpu_hotspot'],
  powerWatts: ['power_draw_watts', 'power_draw_instant_watts', 'power_draw_average_watts'],
  powerLimitWatts: ['enforced_power_limit_watts', 'power_limit_watts'],
  fanPercent: ['fan_speed_ratio'],
  coreClockHz: ['clocks_current_graphics_clock_hz'],
  memoryClockHz: ['clocks_current_memory_clock_hz'],
  recoveryAction: ['gpu_recovery_action'],
} as const satisfies Record<keyof GpuSensors, readonly string[]>

const gpuMetrics = new Set([
  ...Object.values(gauges).flat(), 'gpu_info', 'xid_last_timestamp_seconds',
  'reset_status_reset_required', 'reset_status_drain_and_reset_recommended',
])
const collectorMetrics = new Set([
  'last_collect_success', 'last_collect_success_timestamp_seconds', 'command_exit_code', 'nvml_return_code',
])
const severeXids = new Set([48, 62, 64, 74, 79, 95, 119, 120])
const throttleMetric = /^(?:clocks_event_reasons|clocks_throttle_reasons)_(.+)$/
const uuidPattern = /^(?:GPU-)?([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i
const samplePattern = /^([a-z_:][a-z0-9_:]*)(?:\{((?:[^"{}\\]|"(?:[^"\\]|\\.)*")*)\})?[ \t]+([+-]?(?:NaN|Inf|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?))(?:[ \t]+-?\d+)?$/i

type RawGpu = {
  values: Map<string, number | null>
  conflicts: Set<string>
  name: string | null
  pciBusId: string | null
  xid: { code: number; timeMs: number } | null
}

type MetricsSample = Omit<GpuReading, 'measuredAt' | 'stale'>

export interface TelemetrySample {
  collection: 'ok' | 'failed' | 'missing'
  measuredAt: string
  gpus: MetricsSample[]
}

function readLabels(raw: string) {
  const values = new Map<string, string>()
  const label = /\s*([a-zA-Z_]\w*)\s*=\s*("(?:[^"\\]|\\.)*")\s*(?:,|$)/gy
  while (label.lastIndex < raw.length) {
    const field = label.exec(raw)
    if (!field || values.has(field[1])) throw new RemoteFailure('invalid_response')
    try {
      values.set(field[1], JSON.parse(field[2]) as string)
    } catch {
      throw new RemoteFailure('invalid_response')
    }
  }
  return values
}

function record(values: Map<string, number | null>, key: string, value: number | null) {
  const previous = values.get(key)
  const conflict = previous !== undefined && previous !== value
  values.set(key, conflict ? null : value)
  return conflict
}

function sensorLabel(value: string | undefined) {
  const label = value?.trim()
  return label && !/^(?:\[?n\/a\]?|\[?not supported\]?)$/i.test(label) && label.length <= 160 ? label : null
}

function normalizeGpu(uuid: string, raw: RawGpu): MetricsSample {
  const inconsistent = new Set<keyof GpuSensors>()
  function gauge(field: keyof GpuSensors) {
    const names = gauges[field]
    if (names.some((name) => raw.conflicts.has(name))) inconsistent.add(field)
    return names.map((name) => raw.values.get(name)).find((value) => value != null) ?? null
  }
  const samples: GpuSensors = {
    utilizationPercent: gauge('utilizationPercent'),
    memoryUsedBytes: gauge('memoryUsedBytes'),
    memoryTotalBytes: gauge('memoryTotalBytes'),
    memoryFreeBytes: gauge('memoryFreeBytes'),
    coreTemperatureC: gauge('coreTemperatureC'),
    memoryTemperatureC: gauge('memoryTemperatureC'),
    hotspotTemperatureC: gauge('hotspotTemperatureC'),
    powerWatts: gauge('powerWatts'),
    powerLimitWatts: gauge('powerLimitWatts'),
    fanPercent: gauge('fanPercent'),
    coreClockHz: gauge('coreClockHz'),
    memoryClockHz: gauge('memoryClockHz'),
    recoveryAction: gauge('recoveryAction'),
  }
  function invalidate(field: keyof GpuSensors) {
    inconsistent.add(field)
    samples[field] = null
  }

  for (const field of ['memoryUsedBytes', 'memoryTotalBytes', 'memoryFreeBytes', 'powerWatts',
    'powerLimitWatts', 'coreClockHz', 'memoryClockHz', 'recoveryAction', 'fanPercent'] as const) {
    if (samples[field] !== null && samples[field] < 0) invalidate(field)
  }
  const total = samples.memoryTotalBytes
  if (total !== null) {
    if (samples.memoryUsedBytes !== null && samples.memoryUsedBytes > total) invalidate('memoryUsedBytes')
    if (samples.memoryFreeBytes !== null && samples.memoryFreeBytes > total) invalidate('memoryFreeBytes')
    if ((samples.memoryUsedBytes ?? 0) + (samples.memoryFreeBytes ?? 0) > total) {
      invalidate('memoryUsedBytes')
      invalidate('memoryFreeBytes')
    }
  }
  if (samples.utilizationPercent !== null) {
    if (samples.utilizationPercent < 0 || samples.utilizationPercent > 1) invalidate('utilizationPercent')
    else samples.utilizationPercent *= 100
  }
  if (samples.fanPercent !== null) samples.fanPercent *= 100
  const throttleFlags = [...raw.values].flatMap(([key, value]) => {
    const reason = throttleMetric.exec(key)?.[1]
    return reason && !['active', 'supported', 'gpu_idle'].includes(reason) && (value === 0 || value === 1)
      ? [{ reason, active: value === 1 }]
      : []
  })
  const recoveryNeeded = (samples.recoveryAction ?? 0) > 0 ||
    raw.values.get('reset_status_reset_required') === 1 ||
    raw.values.get('reset_status_drain_and_reset_recommended') === 1
  const faulted = recoveryNeeded || Boolean(raw.xid && severeXids.has(raw.xid.code))
  const measured = Object.entries(samples).some(([field, value]) => field !== 'recoveryAction' && value !== null)

  return {
    ...samples,
    uuid,
    name: raw.name,
    pciBusId: raw.pciBusId,
    state: faulted ? 'faulted' : measured ? 'available' : 'unknown',
    inconsistentFields: [...inconsistent],
    throttleReasons: throttleFlags.length ? throttleFlags.filter((flag) => flag.active).map((flag) => flag.reason) : null,
    xidCode: raw.xid?.code ?? null,
  }
}

export function parseNvidiaMetrics(body: string, now = Date.now()): TelemetrySample {
  const collection = new Map<string, number | null>()
  const devices = new Map<string, RawGpu>()
  let hasSamples = false

  for (const source of body.split('\n')) {
    const line = source.trim()
    if (!line || line.startsWith('#')) continue
    const sample = samplePattern.exec(line)
    if (!sample) throw new RemoteFailure('invalid_response')
    hasSamples = true
    if (!sample[1].startsWith('nvidia_smi_')) continue

    const metric = sample[1].slice('nvidia_smi_'.length)
    const numeric = Number(sample[3])
    const value = Number.isFinite(numeric) ? numeric : null
    if (collectorMetrics.has(metric) && !sample[2]) record(collection, metric, value)
    if (!gpuMetrics.has(metric) && !throttleMetric.test(metric)) continue

    const labels = readLabels(sample[2] ?? '')
    const id = uuidPattern.exec(labels.get('uuid') ?? '')?.[1]?.toLowerCase()
    if (!id) continue
    const uuid = `GPU-${id}`
    const device = devices.get(uuid) ?? {
      values: new Map(), conflicts: new Set<string>(), name: null, pciBusId: null, xid: null,
    }
    devices.set(uuid, device)
    if (devices.size > 128) throw new RemoteFailure('invalid_response')

    if (metric === 'gpu_info' && value === 1) {
      device.name = sensorLabel(labels.get('name'))
      device.pciBusId = sensorLabel(labels.get('pci_bus_id'))
    } else if (metric === 'xid_last_timestamp_seconds' && value !== null) {
      const code = Number(labels.get('xid'))
      const timeMs = value * 1000
      if (Number.isInteger(code) && code > 0 && timeMs <= now + 10_000 && timeMs >= now - 300_000 &&
          (!device.xid || (severeXids.has(code) && !severeXids.has(device.xid.code)) ||
            (severeXids.has(code) === severeXids.has(device.xid.code) && timeMs > device.xid.timeMs))) {
        device.xid = { code, timeMs }
      }
    } else {
      if (record(device.values, metric, value)) device.conflicts.add(metric)
    }
  }

  if (!hasSamples) throw new RemoteFailure('invalid_response')
  const reportedAt = (collection.get('last_collect_success_timestamp_seconds') ?? 0) * 1000
  const measuredAt = new Date(reportedAt > 0 && reportedAt <= now + 10_000 ? reportedAt : now).toISOString()
  const failed = reportedAt > now + 10_000 || collection.get('last_collect_success') === 0 ||
    (collection.get('command_exit_code') ?? 0) !== 0 || (collection.get('nvml_return_code') ?? 0) !== 0
  const gpus = [...devices].map(([uuid, raw]) => normalizeGpu(uuid, raw))
  return { collection: failed ? 'failed' : gpus.length ? 'ok' : 'missing', measuredAt, gpus }
}

export function createNvidiaAdapter(client: TargetClient) {
  return async (url: string, signal: AbortSignal) => parseNvidiaMetrics(await client.read(url, 'metrics', signal))
}
