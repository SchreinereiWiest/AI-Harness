import type { NodeInferencePolicy } from './inference.js'

export type BackendKind = 'OLLAMA'

export interface NodeReference {
  id: string
  name: string
  enabled: boolean
  backend: BackendKind
}

export interface NodeInput {
  name: string
  enabled: boolean
  ollamaUrl: string
  telemetryUrl: string | null
  inference?: NodeInferencePolicy
}

export interface NodeConfiguration extends NodeReference, NodeInput {
  updatedAt: string
}

export type ServiceState =
  | 'pending' | 'reachable' | 'unreachable' | 'timeout' | 'unauthorized'
  | 'invalid_response' | 'blocked' | 'disabled' | 'unconfigured'

export interface ServiceCheck {
  state: ServiceState
  checkedAt: string | null
  successfulAt: string | null
  stale: boolean
}

export type GpuState = 'available' | 'faulted' | 'unknown' | 'missing'

export interface GpuSensors {
  utilizationPercent: number | null
  memoryUsedBytes: number | null
  memoryTotalBytes: number | null
  memoryFreeBytes: number | null
  coreTemperatureC: number | null
  memoryTemperatureC: number | null
  hotspotTemperatureC: number | null
  powerWatts: number | null
  powerLimitWatts: number | null
  fanPercent: number | null
  coreClockHz: number | null
  memoryClockHz: number | null
  recoveryAction: number | null
}

export interface GpuReading extends GpuSensors {
  uuid: string
  name: string | null
  pciBusId: string | null
  state: GpuState
  measuredAt: string
  stale: boolean
  inconsistentFields: Array<keyof GpuSensors>
  throttleReasons: string[] | null
  xidCode: number | null
}

export interface ComputeNodeStatus extends NodeReference {
  ollama: ServiceCheck
  telemetry: ServiceCheck
  backendVersion: string | null
  gpuState: 'pending' | 'available' | 'degraded' | 'missing' | 'unavailable' | 'stale' | 'disabled' | 'unconfigured'
  gpuMeasuredAt: string | null
  gpus: GpuReading[]
}

export interface ModelDeployment {
  name: string
  digest: string | null
  family: string | null
  quantization: string | null
  capabilities: string[] | null
  installed: boolean | null
  loadState: 'loaded' | 'unloaded' | 'unknown'
  diskBytes: number | null
  vramBytes: number | null
  contextLength: number | null
  expiresAt?: string | null
  residentDigest?: string | null
}

export interface NodeModels {
  node: NodeReference
  catalog: ServiceCheck
  running: ServiceCheck
  models: ModelDeployment[]
}
