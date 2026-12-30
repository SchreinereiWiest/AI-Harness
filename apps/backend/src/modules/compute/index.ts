import { createNvidiaAdapter } from '../../adapters/compute/nvidia.js'
import { createOllamaAdapter } from '../../adapters/compute/ollama.js'
import { createTargetClient } from '../../adapters/compute/transport.js'
import type { Database } from '../../db/client.js'
import { readComputeConfig } from './config.js'
import { createComputeMonitor } from './monitor.js'
import { createRegistry } from './registry.js'

export function createCompute(db: Database, config = readComputeConfig(process.env, db)) {
  const registry = createRegistry(db, config.policy)
  const client = createTargetClient(config.policy, config.COMPUTE_TIMEOUT_MS)
  const monitor = createComputeMonitor(registry.list, createOllamaAdapter(client), createNvidiaAdapter(client), config)
  return { registry, monitor, policy: config.policy }
}

export type ComputeModule = ReturnType<typeof createCompute>
