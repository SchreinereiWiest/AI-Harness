import { Router } from 'express'
import type { HealthResponse, ReadinessResponse } from '@ai-harness/shared'
import type { Config } from '../config.js'
import { checkDatabase, type Database } from '../db/client.js'
import { createAuthRepository } from '../modules/auth/repository.js'
import { createAuth } from '../modules/auth/router.js'
import type { ComputeModule } from '../modules/compute/index.js'
import { createComputeRouter } from '../modules/compute/router.js'
import { createModelsRouter } from '../modules/models/router.js'
import { createInferenceRouter } from '../modules/inference/router.js'
import { requireSameOrigin } from './middleware.js'
import { ApiError } from './errors.js'
import { configuredRuntime } from '../modules/agents/pool.js'
import { createTargetClient } from '../adapters/compute/transport.js'
import type { AgentConfig } from '../modules/agents/config.js'
import { createAgentsRouter } from '../modules/agents/router.js'
import { createConversationsRouter } from '../modules/conversations/router.js'
import { createTasksRouter } from '../modules/tasks/router.js'
import { createNoticesRouter } from '../modules/assistant/notices.js'
import { createVoiceRouter } from '../modules/assistant/voice.js'
import { createArtifactsRouter } from '../modules/assistant/artifacts.js'
import { createProfilesRouter } from '../modules/assistant/profiles.js'
import { createIntegrationsRouter } from '../modules/integrations/router.js'
import { createSecurityRouter } from '../modules/security/router.js'
import { readInferenceConfig } from '../modules/inference/validation.js'

export function createApiRouter(
  config: Config, db: Database, isShuttingDown: () => boolean, compute: ComputeModule,
  agents: AgentConfig | null, callbackReady: () => boolean,
) {
  const router = Router()
  const auth = createAuth(config, createAuthRepository(db))

  // Der Health-Endpunkt beantwortet nur die Frage, ob der HTTP-Prozess erreichbar ist.
  router.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'ai-harness',
      timestamp: new Date().toISOString(),
    } satisfies HealthResponse)
  })

  // Readiness meldet zusätzlich, ob die App mit der Datenbank arbeiten kann und Anfragen annehmen soll.
  router.get('/ready', async (_req, res) => {
    const databaseUp = await checkDatabase(db)
    const ready = databaseUp && !isShuttingDown() && callbackReady()
    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'unavailable',
      checks: { database: databaseUp ? 'up' : 'down' },
    } satisfies ReadinessResponse)
  })

  const runtime = agents && configuredRuntime(db, createTargetClient(compute.policy, 5000), agents)
  router.use('/agent-gateway', (_req, _res, next) => {
    next(new ApiError(404, 'NOT_FOUND', 'Route not found.'))
  })
  router.use(requireSameOrigin(config.APP_ORIGIN))
  router.use('/auth', auth.router)
  // requireSession lädt den Benutzer. Danach prüft requireRole die Rolle aus der Datenbank.
  router.get('/admin/access', auth.requireSession, auth.requireRole('ADMIN'), auth.sendSession)
  router.use('/security', createSecurityRouter(db, auth))
  router.use('/integrations', createIntegrationsRouter(db, auth, agents))
  router.use('/compute', createComputeRouter(compute.registry, compute.monitor, auth))
  router.use('/inference', createInferenceRouter(db, compute, auth, isShuttingDown, config.APP_ORIGIN))
  router.use('/models', createModelsRouter(compute.registry, compute.monitor, auth))
  router.use('/conversations', createConversationsRouter(db, auth, compute, agents, readInferenceConfig(), isShuttingDown, config.APP_ORIGIN))
  router.use('/notifications', createNoticesRouter(db, auth))
  router.use('/voice', createVoiceRouter(db, auth, compute.policy))
  router.use('/results', createArtifactsRouter(db, auth))
  router.use('/profiles', createProfilesRouter(db, auth, compute))
  router.use('/tasks', createTasksRouter(db, auth, isShuttingDown, config.APP_ORIGIN))
  router.use('/agents', createAgentsRouter(db, auth, agents, runtime, readInferenceConfig().INFERENCE_RETENTION_HOURS,
    config.APP_ORIGIN, isShuttingDown))
  return router
}
