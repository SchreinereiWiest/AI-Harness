import { Router } from 'express'
import type { createAuth } from '../auth/router.js'
import type { ComputeMonitor } from '../compute/monitor.js'
import type { NodeRegistry } from '../compute/registry.js'

export function createModelsRouter(registry: NodeRegistry, monitor: ComputeMonitor, auth: ReturnType<typeof createAuth>) {
  const router = Router()
  router.get('/', auth.requireSession, auth.requireRole('ADMIN'), async (_req, res) => {
    res.json((await registry.list()).map(monitor.models))
  })
  return router
}
