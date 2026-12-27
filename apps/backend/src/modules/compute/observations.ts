import type { GpuReading, ServiceCheck, ServiceState } from '@ai-harness/shared'
import type { TelemetrySample } from '../../adapters/compute/nvidia.js'
import { failureState } from '../../adapters/compute/transport.js'

export interface Observation<T> {
  state: ServiceState
  checkedAt: number | null
  successfulAt: number | null
  sampledFrom: number | null
  value: T | null
}

export function observation<T>(): Observation<T> {
  return { state: 'pending', checkedAt: null, successfulAt: null, sampledFrom: null, value: null }
}

export function failObservation<T>(entry: Observation<T>, state: ServiceState) {
  entry.state = state
  entry.checkedAt = Date.now()
}

export async function collect<T>(entry: Observation<T>, operation: () => Promise<T>, signal: AbortSignal) {
  const sampledFrom = Date.now()
  try {
    const value = await operation()
    if (!signal.aborted) {
      entry.value = value
      entry.state = 'reachable'
      entry.sampledFrom = sampledFrom
      entry.checkedAt = entry.successfulAt = Date.now()
    }
    return true
  } catch (error) {
    if (!signal.aborted) failObservation(entry, failureState(error))
    return false
  }
}

export function timestamp(time: number | null) {
  return time === null ? null : new Date(time).toISOString()
}

export function serviceView<T>(entry: Observation<T>, available: ServiceState, maxAgeMs: number, now: number): ServiceCheck {
  return {
    state: available === 'pending' ? entry.state : available,
    checkedAt: timestamp(entry.checkedAt),
    successfulAt: timestamp(entry.successfulAt),
    stale: entry.successfulAt !== null && (entry.state !== 'reachable' || now - entry.successfulAt > maxAgeMs),
  }
}

export type GpuHistory = { measuredAt: string | null; gpus: GpuReading[] }

export function mergeGpuSamples(history: GpuHistory, sample: TelemetrySample): GpuHistory {
  const prior = new Map(history.gpus.map((gpu) => [gpu.uuid, gpu]))
  const present = sample.gpus.map((gpu): GpuReading => {
    const previous = prior.get(gpu.uuid)
    prior.delete(gpu.uuid)
    if (sample.collection === 'failed' && previous) {
      return {
        ...previous,
        state: gpu.state === 'faulted' ? 'faulted' : previous.state,
        xidCode: gpu.xidCode ?? previous.xidCode,
        recoveryAction: gpu.recoveryAction ?? previous.recoveryAction,
        stale: true,
      }
    }
    return { ...gpu, measuredAt: sample.measuredAt, stale: sample.collection === 'failed' }
  })
  const absent = [...prior.values()].map((gpu): GpuReading => ({
    ...gpu, state: sample.collection === 'failed' ? gpu.state : 'missing', stale: true,
  }))
  return {
    measuredAt: sample.collection === 'ok' || (!history.measuredAt && present.length)
      ? sample.measuredAt : history.measuredAt,
    gpus: [...present, ...absent].slice(0, 128),
  }
}
