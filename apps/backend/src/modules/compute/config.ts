import { z } from 'zod'
import type { SecurityDb } from '../security/bootstrap.js'
import { createManagedCompute } from '../security/identities.js'
import { createTargetPolicy } from '../../adapters/compute/policy.js'

const settings = z.object({
  COMPUTE_TIMEOUT_MS: z.coerce.number().int().min(250).max(5000).default(2000),
  COMPUTE_GPU_POLL_MS: z.coerce.number().int().min(3000).max(60_000).default(5000),
  COMPUTE_MODEL_POLL_MS: z.coerce.number().int().min(15_000).max(300_000).default(20_000),
  COMPUTE_CONCURRENCY: z.coerce.number().int().min(1).max(12).default(4),
})

export function readComputeConfig(env: NodeJS.ProcessEnv = process.env, db?: SecurityDb) {
  const config = settings.safeParse(env)
  if (!config.success) {
    throw new Error(`Invalid or missing configuration: ${config.error.issues.map((issue) => issue.path.join('.')).join(', ')}`)
  }

  try {
    const targets: unknown = env.SECURITY_COMPUTE_LEGACY_DISABLED === '1' ? [] : JSON.parse(env.COMPUTE_TARGETS?.trim() || '[]')
    const denied = env.COMPUTE_DENIED_NETWORKS?.split(',').map((entry) => entry.trim()).filter(Boolean) ?? []
    return { ...config.data, policy: createTargetPolicy(targets, denied, env, db && createManagedCompute(db, env)) }
  } catch {
    // Fehler aus der JSON- und Secret-Validierung können private Eingabewerte enthalten.
    throw new Error('Invalid or missing configuration: COMPUTE_TARGETS, COMPUTE_DENIED_NETWORKS or target secret')
  }
}
