import { z } from 'zod'
import type { Database } from '../../db/client.js'
import { createTargetClient, decodeBody } from '../../adapters/compute/transport.js'
import { createTargetPolicy, parseBaseUrl, type TargetService } from '../../adapters/compute/policy.js'
import { credentialMetadata, vault } from './credentials.js'
import { invalid, securityBootstrap, type SecurityDb } from './bootstrap.js'
import { heartbeatMaxAge } from '../enrollment/router.js'
import { securityZones } from './zones.js'
import { certFingerprint } from './pki.js'

export const computeKind = (service: TargetService) => 'COMPUTE_' + service.toUpperCase()
export const computeService = (kind: string) => kind.slice('COMPUTE_'.length).toLowerCase() as TargetService
export const identitySelect = {
  id: true, ref: true, kind: true, name: true, tenant: true, zone: true, endpoint: true, nodeId: true, state: true,
  revision: true, epoch: true, testedRevision: true, testStatus: true, testedAt: true, observedAt: true, inventory: true,
  appComputePairing: { select: { tenant: true, subject: true, project: true, peer: true, audience: true,
    bootstrap: true, scopes: true, approvedAt: true } },
  credentials: { select: credentialMetadata, orderBy: { kind: 'asc' } as const },
  certificates: { select: { fingerprint: true, name: true, role: true, serial: true, issuer: true, state: true,
    validFrom: true, expiresAt: true, retireAt: true }, orderBy: { createdAt: 'desc' } as const, take: 16 },
} as const

export function createManagedCompute(db: SecurityDb, env = process.env) {
  async function rule(service: TargetService, value: string, probeId?: string, resolveSecret = true) {
    const target = parseBaseUrl(value, service)
    if (!target) return { owned: false as const }
    const kind = computeKind(service)
    const row = await db.serviceIdentity.findUnique({ where: { kind_endpoint: { kind, endpoint: target.key } },
      include: { credentials: { select: credentialMetadata } } })
    if (!row || (probeId ? row.id !== probeId : !row.managedAt)) return { owned: false as const }
    if (!probeId && (row.state !== 'ACTIVE' || row.revision !== row.testedRevision)) return { owned: true as const }
    if (!row.nodeId || !await securityBootstrap(db, env).installation().catch(() => null)) return { owned: true as const }
    try {
      const now = new Date()
      const node = await db.serviceIdentity.findFirst({ where: { kind: 'NODE', nodeId: row.nodeId, zone: row.zone, state: 'ACTIVE',
        observedAt: { gt: new Date(now.getTime() - heartbeatMaxAge) } } })
      if (!node?.endpoint || URL.parse(node.endpoint)?.hostname !== target.hostname) return { owned: true as const }
      const presented = await db.serviceCertificate.findMany({ where: { serviceId: node.id, name: target.hostname, epoch: node.epoch,
        role: 'NODE_SERVER', expiresAt: { gt: now }, OR: [{ state: 'CURRENT' }, { state: 'PREVIOUS', retireAt: { gt: now } }] },
      select: { fingerprint: true, expiresAt: true, retireAt: true, state: true } })
      if (!presented.length) return { owned: true as const }
      const zone = securityZones(env).endpoint(row.zone, row.kind, target.key)
      const valid = row.credentials.find(entry => entry.kind === 'COMPUTE_BEARER' && !entry.revokedAt &&
        (!entry.expiresAt || entry.expiresAt > now))
      if (!valid) return { owned: true as const }
      if (!resolveSecret) return { owned: true as const, available: true as const, key: target.key }
      const credentials = await vault(db, env).material(row.id, row.revision, ['COMPUTE_BEARER'], Boolean(probeId))
      return { owned: true as const, available: true as const, key: target.key, target: { ...target,
        token: credentials.get('COMPUTE_BEARER'), permits: zone.address,
        caFile: env.SECURITY_NODE_CA_FILE, verify: (certificate: Parameters<typeof certFingerprint>[0]) =>
          presented.some(cert => cert.fingerprint === certFingerprint(certificate) && cert.expiresAt > new Date() &&
            (cert.state === 'CURRENT' || cert.retireAt && cert.retireAt > new Date())) } }
    } catch { return { owned: true as const } }
  }
  return rule
}

export async function probeCompute(db: Database, row: { id: string; kind: string; endpoint: string | null }, env = process.env) {
  if (!row.endpoint || !row.kind.startsWith('COMPUTE_')) throw invalid()
  const url = row.endpoint
  const service = computeService(row.kind)
  const managed = createManagedCompute(db, env)
  const policy = createTargetPolicy([], [], env, (type, endpoint) => managed(type, endpoint, row.id))
  const client = createTargetClient(policy, 4000)
  const signal = AbortSignal.timeout(6000)
  switch (service) {
    case 'ollama':
      return z.object({ version: z.string() }).parse(JSON.parse(await client.read(url, 'version', signal)))
    case 'telemetry':
      return client.read(url, 'metrics', signal)
    case 'inference':
      return z.object({ version: z.string() }).parse(JSON.parse(await client.inferenceHealth(url, signal)))
    case 'speech':
      return z.object({ contract: z.literal('speech-bridge-v1'), status: z.literal('ok') })
        .parse(JSON.parse((await client.speech(url, 'health', signal, 4500, decodeBody)).value))
    case 'hermes':
      return z.object({ harness_bridge: z.object({ contract: z.literal('run-bound-v1'), tool_manifest: z.union([z.literal(1), z.literal(2)]),
        model_gateway_only: z.literal(true), autonomous_jobs: z.literal(false) }),
        features: z.object({ run_submission: z.literal(true) }) })
        .parse(JSON.parse((await client.hermes(url, 'capabilities', signal, decodeBody)).value))
    case 'comfy':
      return (await client.comfy(url, { name: 'health' }, signal, decodeBody)).value
    case 'multimodal':
      return z.object({ status: z.literal('ok'), contract: z.literal('local-multimodal-embedding-v1') })
        .parse(JSON.parse(await client.multimodalHealth(url, signal)))
  }
}
