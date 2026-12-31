import { createMultimodalExecutor } from './multimodal.js'
import { assertAppComputeLease, cleanupComputeArtifacts, computeArtifactReader } from '../integrations/compute-service.js'
import { createRenderExecutor } from './render.js'
import { createFileStore } from '../assistant/files.js'
import express from 'express'
import { createTargetClient } from '../../adapters/compute/transport.js'
import { createOllamaInference } from '../../adapters/compute/inference.js'
import { loadEnv, readDatabaseUrl } from '../../config.js'
import { checkDatabase, createDatabase } from '../../db/client.js'
import { log } from '../../logging.js'
import { readComputeConfig } from '../compute/config.js'
import { createCompute } from '../compute/index.js'
import { createJobStore } from './store.js'
import { readInferenceConfig } from './validation.js'
import { createWorker } from './worker.js'
import { createHermes } from '../../adapters/compute/hermes.js'
import { readAgentsConfig } from '../agents/config.js'
import { agentPool } from '../agents/pool.js'
import { createAgentWorker } from '../agents/worker.js'

function start() {
  loadEnv()
  const databaseUrl = readDatabaseUrl()
  const config = readInferenceConfig()
  const db = createDatabase(databaseUrl)
  const monitoring = readComputeConfig(process.env, db)
  const files = createFileStore(db)
  const image = computeArtifactReader(db, files)
  const cleanup = setInterval(() => {
    void Promise.all([files.expire(), cleanupComputeArtifacts(db)]).catch(() => log('error', 'artifact_cleanup_failed'))
  }, 60000).unref()
  const compute = createCompute(db, monitoring)
  const client = createTargetClient(monitoring.policy, monitoring.COMPUTE_TIMEOUT_MS)
  const jobs = createJobStore(db, config)
  const worker = createWorker(jobs, compute, createOllamaInference(client, config,
    image), config, createRenderExecutor(compute, db, client), createMultimodalExecutor(compute, db, client, image), id => assertAppComputeLease(db, id))
  const agents = readAgentsConfig(monitoring.policy)
  const orchestration = createAgentWorker(db, agents, agents && !agents.pool ? createHermes(client, agents.url) : null,
    jobs, config.INFERENCE_RETENTION_HOURS, agents?.pool ? agentPool(db, client, agents) : undefined)
  const app = express()
  app.disable('x-powered-by')
  let stopping = false
  app.get('/health', (_req, res) => res.sendStatus(200))
  app.get('/ready', async (_req, res) => res.sendStatus(!stopping && await checkDatabase(db, true) ? 200 : 503))
  const server = app.listen(5101, '0.0.0.0', () => {
    compute.monitor.start()
    worker.start()
    orchestration.start()
    log('info', 'inference_worker_started')
  })
  async function stop(code: number) {
    if (stopping) return
    stopping = true
    server.close()
    clearInterval(cleanup)
    const deadline = setTimeout(() => process.exit(1), 18_000).unref()
    try {
      await Promise.all([worker.stop(), orchestration.stop(), compute.monitor.stop()])
      await db.$disconnect()
      process.exitCode = code
    } catch {
      process.exitCode = 1
      log('error', 'inference_worker_shutdown_failed')
    } finally {
      clearTimeout(deadline)
    }
  }
  server.once('error', () => { void stop(1) })
  process.once('SIGINT', () => { void stop(0) })
  process.once('SIGTERM', () => { void stop(0) })
}

try {
  start()
} catch {
  log('error', 'inference_worker_configuration_invalid')
  process.exitCode = 1
}
