import { createHermes } from '../../adapters/compute/hermes.js'
import { RemoteFailure, type TargetClient } from '../../adapters/compute/transport.js'
import type { Database } from '../../db/client.js'
import type { AgentConfig } from './config.js'
import { active, type Tx } from './store.js'
import { heartbeatMaxAge } from '../enrollment/router.js'
import { securityBootstrap } from '../security/bootstrap.js'

export async function runtimeCandidates(db: Pick<Database, 'serviceIdentity' | 'serviceCertificate' | 'securityInstallation'>) {
  if (!await securityBootstrap(db).installation().catch(() => null)) return []
  const now = new Date()
  const certificate = { role: 'GATEWAY_CLIENT', expiresAt: { gt: now }, OR: [
    { state: 'CURRENT' }, { state: 'PREVIOUS', retireAt: { gt: now } },
  ] }
  const enrolled = await db.serviceIdentity.findMany({ where: { kind: 'NODE', nodeId: { not: null }, state: 'ACTIVE',
    observedAt: { gt: new Date(now.getTime() - heartbeatMaxAge) },
    certificates: { some: certificate },
  }, select: { nodeId: true, epoch: true, zone: true, certificates: { where: certificate, select: { epoch: true } } } })
  const nodes = enrolled.filter(node => node.certificates.some(leaf => leaf.epoch === node.epoch))
  if (!nodes.length) return []
  const rows = await db.serviceIdentity.findMany({ where: { kind: 'COMPUTE_HERMES', state: 'ACTIVE',
    managedAt: { not: null }, nodeId: { in: nodes.flatMap(node => node.nodeId ? [node.nodeId] : []) } },
  orderBy: [{ testedAt: 'asc' }, { id: 'asc' }], take: 32 })
  return rows.flatMap(row => {
    const node = nodes.find(node => node.nodeId === row.nodeId && node.zone === row.zone)
    return row.revision === row.testedRevision && row.endpoint && row.nodeId && node
      ? [{ id: row.id, revision: row.revision, endpoint: row.endpoint, nodeId: row.nodeId, epoch: node.epoch }] : []
  })
}

export type RuntimeIdentity = Awaited<ReturnType<typeof runtimeCandidates>>[number]
export function agentPool(db: Database, client: TargetClient, config: AgentConfig) {
  return {
    async candidates() {
      return (await runtimeCandidates(db)).map(entry => ({ entry, runtime: createHermes(client, entry.endpoint) }))
    },
    async reserve(tx: Tx, entry: RuntimeIdentity) {
      const fresh = (await runtimeCandidates(tx)).find(row => row.id === entry.id && row.revision === entry.revision && row.epoch === entry.epoch)
      if (!fresh) return false
      return !await tx.agentRun.count({ where: { runtimeServiceId: entry.id, OR: [
        { status: { in: active } }, { status: 'INTERRUPTED', deadline: { gt: new Date(Date.now() - config.timeoutMs) } },
      ] } })
    },
  }
}

export function configuredRuntime(db: Database, client: TargetClient, config: AgentConfig) {
  const legacy = createHermes(client, config.url)
  if (!config.pool) return legacy
  return {
    ...legacy,
    async discover(signal: AbortSignal) {
      for (const { runtime } of await agentPool(db, client, config).candidates()) {
        try {
          const discovery = await runtime.discover(signal)
          const bridge = discovery.capabilities.harness_bridge
          if (bridge?.pin === config.pin && bridge.tool_manifest === 2 &&
              bridge.effective_tools.length === config.tools.length && bridge.effective_tools.every(name => config.tools.some(tool => tool === name))) {
            return discovery
          }
        } catch { if (signal.aborted) break }
      }
      throw new RemoteFailure('unreachable')
    },
  }
}
