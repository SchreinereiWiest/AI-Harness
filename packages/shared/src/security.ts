export type CertificateRole = 'NODE_CLIENT' | 'GATEWAY_CLIENT' | 'NODE_SERVER' | 'RELAY_SERVER'

export interface NodeDesired {
  version: 1
  installation: string
  nodeId: string
  epoch: number
  revision: number
  state: 'PENDING' | 'ACTIVE' | 'DRAINING' | 'DISABLED'
  expiresAt: string
  services: { id: string; kind: string; endpoint: string; revision: number }[]
}

export interface NodeInventory {
  contract: 1
  cpu: number
  ramMiB: number
  gpus: { id: string; memoryMiB: number; model?: string; availableMiB?: number }[]
  providers: { id: string; version: string; ready: boolean; bridgePin?: string; toolContract?: number }[]
  models?: { name: string; digest: string }[]
}

export interface NodeCertificate {
  fingerprint: string
  certificate: string
  expiresAt: string
}

export interface NodeEnrollmentResult {
  version: 1
  nodeId: string
  epoch: number
  client: NodeCertificate
  config: string
  signature: string
  ca: string
}

export type SecurityState = 'PENDING' | 'ACTIVE' | 'DRAINING' | 'DISABLED' | 'REVOKED'
export interface ServiceIdentityView {
  id: string
  ref: string
  kind: string
  name: string
  tenant: string
  zone: string
  endpoint: string | null
  nodeId: string | null
  state: SecurityState
  revision: number
  epoch: number
  testedRevision: number | null
  testStatus: string | null
  testedAt: string | null
  observedAt: string | null
  inventory: NodeInventory | null
  appComputePairing?: { tenant: string; subject: string; project: string; peer: string; audience: string;
    bootstrap: string; scopes: string[]; approvedAt: string | null } | null
  credentials: { id: string; kind: string; revision: number; expiresAt: string | null; revokedAt: string | null; createdAt?: string; lastUsedAt?: string | null }[]
  certificates: { fingerprint: string; name: string; role: string; serial: string; issuer: string; state: string;
    validFrom: string; expiresAt: string; retireAt: string | null }[]
}

export interface SecuritySnapshot {
  timestamp: string
  source: 'LEGACY' | 'MANAGED'
  computeSource: 'LEGACY' | 'MANAGED'
  revision: number
  available: boolean
  issuer: boolean
  appIssuer?: boolean
  services: ServiceIdentityView[]
  zones: { id: string; kinds: string[]; dnsSuffix: string; ports: number[] }[]
  audit: { id: string; actorId: string | null; serviceId: string | null; event: string; revision: number | null; createdAt: string }[]
  nextAudit: string | null
  grants: { integrationId: string; ownerId: string; revision: number; revokedAt: string | null; config: unknown }[]
}
