import express from 'express'
import type { createAuth } from '../auth/router.js'
import { ApiError } from '../../http/errors.js'
import type { ComputeMonitor } from './monitor.js'
import { nodeConfiguration, nodeId, type NodeRegistry } from './registry.js'

export function createComputeRouter(registry: NodeRegistry, monitor: ComputeMonitor, auth: ReturnType<typeof createAuth>) {
  const router = express.Router()
  const admin = auth.requireRole('ADMIN')
  const json = express.json({ limit: '4kb' })

  function parseId(value: unknown) {
    const id = nodeId.safeParse(value)
    if (!id.success) throw new ApiError(400, 'INVALID_COMPUTE_NODE_ID', 'Invalid compute node ID.')
    return id.data
  }

  async function getNode(value: unknown) {
    const node = await registry.find(parseId(value))
    if (!node) throw new ApiError(404, 'COMPUTE_NODE_NOT_FOUND', 'Compute node not found.')
    return node
  }

  router.use(auth.requireSession)
  router.get('/nodes', async (_req, res) => {
    res.json((await registry.list()).map(monitor.nodeStatus))
  })
  router.get('/nodes/configuration', admin, async (_req, res) => {
    res.json((await registry.list()).map(nodeConfiguration))
  })
  router.post('/nodes', admin, json, async (req, res) => {
    const node = await registry.create(req.body)
    monitor.register(node)
    res.status(201).json(nodeConfiguration(node))
  })
  router.put('/nodes/:id', admin, json, async (req, res) => {
    const node = await registry.replace(parseId(req.params.id), req.body)
    if (!node) throw new ApiError(404, 'COMPUTE_NODE_NOT_FOUND', 'Compute node not found.')
    monitor.register(node)
    res.json(nodeConfiguration(node))
  })
  router.get('/nodes/:id/gpus', async (req, res) => {
    res.json(monitor.nodeStatus(await getNode(req.params.id)))
  })
  router.post('/nodes/:id/check', admin, async (req, res) => {
    const node = await getNode(req.params.id)
    if (!node.enabled) throw new ApiError(409, 'COMPUTE_NODE_DISABLED', 'Enable the compute node before testing it.')
    monitor.check(node)
    res.status(202).json(monitor.nodeStatus(node))
  })
  return router
}
