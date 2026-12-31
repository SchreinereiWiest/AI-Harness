import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:https'
import { isIP } from 'node:net'
import { isAbsolute } from 'node:path'
import { TLSSocket } from 'node:tls'
import express from 'express'
import { rateLimit } from 'express-rate-limit'
import { z } from 'zod'
import type { Database } from '../../db/client.js'
import { ApiError, handleError } from '../../http/errors.js'
import { requestContext } from '../../http/middleware.js'
import { createFileStore } from '../assistant/files.js'
import { maxImageBytes } from '../assistant/png.js'
import { inferenceConfiguration } from '../compute/registry.js'
import type { ComputeModule } from '../compute/index.js'
import { multimodalDeployment, multimodalInput, multimodalVersion, type MultimodalDeployment } from '../inference/multimodal.js'
import type { InferenceRequest } from '@ai-harness/shared'
import { createJobStore } from '../inference/store.js'
import { maxOutput, parseInferenceRequest, readInferenceConfig } from '../inference/validation.js'
import { assertVisionInput, visionVersion } from '../inference/vision.js'
import { confirmComputePairing, createComputePairingRouter } from './compute-pairing.js'
import { audit, conflict, invalid, securityBootstrap } from '../security/bootstrap.js'
import { activeArtifact, artifactPolicy, artifactReceipt, closeArtifact, putArtifactGrant, readAppImage, uploadArtifact } from './compute-artifacts.js'
import { reference } from './deployment.js'

const hex = z.string().regex(/^[a-f0-9]{64}$/)
const uuid = z.uuid()
const actor = z.string().min(1).max(128)
const clientConfig = z.strictObject({
  id: reference, version: z.number().int().positive(), tokenSha256: hex, certificateSha256: hex,
  ownerId: uuid, subject: actor, tenant: uuid, project: uuid, enabled: z.boolean(),
  images: z.array(z.strictObject({ id: uuid, sha256: hex })).max(512),
  uploads: z.array(z.strictObject({ id: uuid, turnId: uuid, sourceHash: hex, imageHash: hex,
    bytes: z.number().int().max(maxImageBytes).positive() })).max(64).default([]),
  artifacts: artifactPolicy.optional(),
  model: z.strictObject({ nodeId: uuid, name: z.string().min(1).max(256), digest: z.string().min(1).max(256) }).optional(),
  contextTokens: z.number().int().min(2048).max(32768), outputTokens: z.number().int().min(64).max(2048),
  embedding: z.strictObject({ modelDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    space: z.string().max(128), preprocessing: z.string().max(128) }).optional(),
})
type Client = z.infer<typeof clientConfig> & { staged?: boolean }
type ClientReader = Pick<Database, 'securityInstallation' | 'serviceIdentity' | 'appComputeGeneration'>
export const approveComputeInput = z.strictObject({
  revision: z.number().int().positive(), confirm: z.literal(true), fingerprint: hex,
  ownerId: uuid, model: clientConfig.shape.model, embedding: clientConfig.shape.embedding,
  contextTokens: clientConfig.shape.contextTokens.default(4096), outputTokens: clientConfig.shape.outputTokens.default(1024),
})
const pairedPolicy = clientConfig.omit({ tokenSha256: true, certificateSha256: true })
export const computeClientInput = clientConfig.omit({ tokenSha256: true }).extend({
  bearer: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
})

const clientsSchema = z.array(clientConfig).min(1).max(32)

const image = z.strictObject({ id: uuid, revision: z.literal(1), sha256: hex })
const identity = { tenant: uuid, project: uuid, subject: actor, item: uuid }
const request = z.discriminatedUnion('contract', [
  z.strictObject({ ...identity, contract: z.literal(visionVersion), purpose: z.literal('design-library-tagging'), image }),
  z.strictObject({ ...identity, contract: z.literal(multimodalVersion), purpose: z.literal('design-library-embedding'), value: multimodalInput }),
])
const missing = () => new ApiError(404, 'APP_JOB_UNAVAILABLE', 'The application job or image is unavailable.')
const unauthorized = () => new ApiError(403, 'APP_UNAUTHORIZED', 'The service identity is unavailable.')
const unavailable = () => new ApiError(503, 'APP_COMPUTE_UNAVAILABLE', 'The selected application compute contract is unavailable.')
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

function requireImage(client: Client, ref: z.infer<typeof image>) {
  const image = client.images.some(entry => entry.id === ref.id && entry.sha256 === ref.sha256)
  const staged = client.uploads?.some(entry => entry.id === ref.id && entry.imageHash === ref.sha256)
  if (!image && !staged) throw missing()
}

function embeddingMatches(client: Client, deployment?: MultimodalDeployment) {
  return client.embedding && deployment && client.embedding.modelDigest === deployment.contract.modelDigest &&
    client.embedding.space === deployment.contract.space && client.embedding.preprocessing === deployment.contract.preprocessing
    ? deployment : undefined
}

function imageOf(selection: InferenceRequest) {
  return selection.kind === 'VISION' ? selection.image :
    selection.kind === 'MULTIMODAL_EMBED' && selection.value.modality === 'image' ? selection.value.image : undefined
}

function serviceKey(client: Client, selection: InferenceRequest) {
  const purpose = selection.kind === 'VISION' ? 'design-library-tagging' : 'design-library-embedding'
  return digest(JSON.stringify([client.version, client.ownerId, client.tenant, client.project, client.subject, purpose, selection]))
}

async function checkInput(db: Pick<Database, 'resultFile'>, client: Client, selection: InferenceRequest) {
  if (selection.kind !== 'VISION' && selection.kind !== 'MULTIMODAL_EMBED') throw missing()
  const ref = imageOf(selection)
  if (ref) {
    requireImage(client, ref)
    await assertVisionInput(db, client.ownerId, ref)
  }
}

export function createAppComputeApi(db: Database, clients: (reader?: ClientReader) => Promise<Client[]>, stopping: () => boolean,
  embedding = (): MultimodalDeployment | undefined | Promise<MultimodalDeployment | undefined> => undefined,
  env = process.env) {
  const app = express()
  const queue = createJobStore(db, readInferenceConfig())
  const files = createFileStore(db)
  app.disable('x-powered-by')
  app.use(requestContext)
  app.use('/api/app-compute/v1/pairing', createComputePairingRouter(db, stopping, env))
  app.use('/api/app-compute/v1', async (req, res, next) => {
    if (stopping()) throw unavailable()
    if (!(req.socket instanceof TLSSocket) || !req.socket.authorized || req.headersDistinct.origin ||
        req.headersDistinct.cookie || req.get('Sec-Fetch-Site') || req.headersDistinct.authorization?.length !== 1) throw unauthorized()
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.get('Authorization') ?? '')?.[1]
    const certificate = req.socket.getPeerCertificate()
    const tokenHash = token && digest(token)
    const client = tokenHash && (await clients().catch(() => [])).find(entry => timingSafeEqual(Buffer.from(entry.tokenSha256, 'hex'), Buffer.from(tokenHash, 'hex')))
    if (!client || !client.enabled || !certificate.raw || digest(certificate.raw) !== client.certificateSha256) throw unauthorized()
    if (client.staged) {
      if (!client.artifacts || req.method !== 'GET' || req.path !== '/capabilities' || req.originalUrl.includes('?')) throw unauthorized()
      await confirmComputePairing(db, client.artifacts.serviceId, client.certificateSha256, env)
    }
    res.set('Cache-Control', 'no-store')
    res.locals.computeService = client
    next()
  }, rateLimit({ windowMs: 60_000, limit: 90, legacyHeaders: false,
    keyGenerator: (_req, res) => (res.locals.computeService as Client).id,
    handler: (_req, _res, next) => next(new ApiError(429, 'APP_BUSY', 'The service request limit was reached.')),
  }), express.json({ limit: '8kb' }))

  async function model(client: Client) {
    const model = client.model
    if (!model) throw unavailable()
    const node = await db.computeNode.findUnique({ where: { id: model.nodeId } })
    const policy = node && inferenceConfiguration(node).models.find(item => item.name === model.name && item.digest === model.digest)
    if (!node?.enabled || node.inferenceDrain || !node.inferenceEnabled || !policy?.kinds.includes('VISION') ||
        policy.vision !== visionVersion || policy.maxContext < client.contextTokens || maxOutput(policy) < client.outputTokens) {
      throw unavailable()
    }
  }

  app.get('/api/app-compute/v1/capabilities', async (_req, res) => {
    const client = res.locals.computeService as Client
    const available: string[] = []
    if (await model(client).then(() => true, () => false)) available.push(visionVersion)
    if (embeddingMatches(client, await embedding())) available.push(multimodalVersion)
    const permitted = client.artifacts ? available.filter(version => client.artifacts!.scopes.some(scope =>
      version === (scope === 'design-library-tagging' ? visionVersion : multimodalVersion))) : available
    res.json({ version: 1, dataPolicy: 'LOCAL_ONLY', available: permitted,
      pending: [visionVersion, multimodalVersion].filter(version => !permitted.includes(version)) })
  })

  app.put('/api/app-compute/v1/artifact-grants/:id', async (req, res) => {
    res.json(await putArtifactGrant(db, res.locals.computeService as Client, req.params.id, req.body))
  })
  app.get('/api/app-compute/v1/artifact-grants/:id', async (req, res) => {
    const row = await activeArtifact(db, res.locals.computeService as Client, req.params.id)
    res.json({ ...artifactReceipt(row), jobId: row.jobId })
  })
  app.post('/api/app-compute/v1/artifact-grants/:id/close', async (req, res) => {
    const body = z.strictObject({ version: z.literal(1) }).safeParse(req.body)
    if (!body.success) throw invalid()
    const id = await closeArtifact(db, res.locals.computeService as Client, req.params.id)
    await cleanupComputeArtifacts(db, id)
    res.json({ version: 1, id, cleaned: true })
  })

  app.put('/api/app-compute/v1/assets/:id', express.raw({ type: 'image/png', limit: maxImageBytes, inflate: false }), async (req, res) => {
    const client = res.locals.computeService as Client
    if (client.artifacts) {
      res.status(201).json(await uploadArtifact(db, client, req.params.id, req.get('X-Content-Sha256'), req.body))
      return
    }
    const id = uuid.safeParse(req.params.id)
    const grant = id.success && client.uploads?.find(value => value.id === id.data)
    if (!grant) throw missing()
    if (!Buffer.isBuffer(req.body) || req.body.length !== grant.bytes || req.get('X-Content-Sha256') !== grant.sourceHash) {
      throw new ApiError(400, 'APP_ASSET_INVALID', 'The upload does not match the authorized file revision.')
    }
    await files.stage(client.ownerId, grant.turnId, grant.id, 'Importbild aus der Design Suite', grant.sourceHash, req.body,
      undefined, grant.imageHash)
    const current = (await clients().catch(() => [])).find(value => value.id === client.id && value.version === client.version && value.enabled)
    if (!current?.uploads?.some(value => value.id === grant.id && value.imageHash === grant.imageHash)) throw missing()
    res.status(201).json({ id: grant.id, revision: 1, sha256: grant.imageHash, dataPolicy: 'LOCAL_ONLY' })
  })

  app.post('/api/app-compute/v1/jobs', async (req, res) => {
    const client = res.locals.computeService as Client
    const input = request.safeParse(req.body)
    if (!input.success) throw new ApiError(400, 'APP_JOB_INVALID', 'Invalid service job request.')
    const { contract, tenant, project, subject, item } = input.data
    if (tenant !== client.tenant || project !== client.project || subject !== client.subject) throw unauthorized()
    let selection: InferenceRequest
    if (input.data.contract === visionVersion) {
      await model(client)
      selection = parseInferenceRequest({
        kind: 'VISION', routing: 'MANUAL', contract, model: client.model,
        contextTokens: client.contextTokens, outputTokens: client.outputTokens, image: input.data.image,
      })
    } else {
      const deployment = embeddingMatches(client, await embedding())
      const node = deployment && await db.computeNode.findUnique({ where: { id: deployment.nodeId } })
      if (!deployment || !node?.enabled || !node.inferenceEnabled || node.inferenceDrain) throw unavailable()
      selection = parseInferenceRequest({
        kind: 'MULTIMODAL_EMBED', routing: 'MANUAL', contract, contextTokens: 512,
        model: { nodeId: deployment.nodeId, name: deployment.model, digest: deployment.contract.modelDigest },
        space: deployment.contract.space, preprocessing: deployment.contract.preprocessing, value: input.data.value,
      })
    }
    const fingerprint = serviceKey(client, selection)
    const job = await db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215906)`
      const latest = (await clients(tx).catch(() => [])).find(entry => entry.id === client.id && entry.enabled &&
        !entry.staged && entry.tokenSha256 === client.tokenSha256 && entry.certificateSha256 === client.certificateSha256)
      if (!latest || latest.tokenSha256 !== client.tokenSha256 || latest.certificateSha256 !== client.certificateSha256 ||
          serviceKey(latest, selection) !== fingerprint) throw unauthorized()
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215901)`
      if (client.artifacts) {
        const grant = await activeArtifact(tx, latest, item)
        const image = imageOf(selection)
        if (!image || image.id !== grant.id || image.sha256 !== grant.binding.sha256 || input.data.purpose !== grant.binding.purpose ||
            !await tx.appComputeArtifactGrant.count({ where: { id: grant.id, payload: { not: null } } })) throw missing()
        if (grant.jobId) return tx.inferenceJob.findUniqueOrThrow({ where: { id: grant.jobId } })
        const row = await queue.enqueueArtifact(tx, client.ownerId, randomUUID(), selection, grant.expiresAt)
        const attached = await tx.appComputeArtifactGrant.updateMany({ where: { id: grant.id, jobId: null,
          closedAt: null, expiresAt: { gt: new Date() } }, data: { jobId: row.id } })
        if (!attached.count) throw conflict()
        await tx.appComputeRequest.create({ data: { clientId: client.id, sourceItem: item, fingerprint, jobId: row.id } })
        return row
      }
      await checkInput(tx, client, selection)
      const previous = await tx.appComputeRequest.findUnique({
        where: { clientId_sourceItem_fingerprint: { clientId: client.id, sourceItem: item, fingerprint } },
        select: { job: { select: { id: true, status: true } } },
      })
      if (previous) return previous.job
      const row = await queue.enqueueIn(tx, client.ownerId, randomUUID(), selection)
      await tx.appComputeRequest.create({ data: { clientId: client.id, sourceItem: item, fingerprint, jobId: row.id } })
      return row
    })
    res.status(202).location('/api/app-compute/v1/jobs/' + job.id).json({ id: job.id, status: job.status })
  })

  async function ownJob(id: unknown, client: Client) {
    const key = uuid.safeParse(id)
    if (!key.success) throw missing()
    const claim = await db.appComputeRequest.findUnique({ where: { jobId: key.data }, include: { job: true } })
    if (!claim || claim.clientId !== client.id || claim.job.ownerId !== client.ownerId) throw missing()
    if (client.artifacts) {
      const row = await activeArtifact(db, client, claim.sourceItem)
      if (row.jobId !== key.data) throw missing()
    }
    let selection
    try { selection = parseInferenceRequest(claim.job.request) } catch { throw missing() }
    if (!client.artifacts) await checkInput(db, client, selection)
    if (claim.fingerprint !== serviceKey(client, selection)) throw missing()
    return claim.job
  }

  app.get('/api/app-compute/v1/jobs/:id', async (req, res) => {
    const client = res.locals.computeService as Client
    const job = await ownJob(req.params.id, client)
    const result = job.status === 'SUCCEEDED' && job.text && job.payloadUntil && job.payloadUntil > new Date()
      ? job.kind === 'MULTIMODAL_EMBED' ? { metadata: JSON.parse(job.text) as unknown, vectors: job.embeddings }
        : (() => {
          const value = JSON.parse(job.text)
          return client.artifacts ? { observations: value.observations } : value
        })() : null
    res.json({ id: job.id, status: job.status, reason: job.reason, result })
  })
  app.post('/api/app-compute/v1/jobs/:id/cancel', async (req, res) => {
    const client = res.locals.computeService as Client
    const job = await ownJob(req.params.id, client)
    const cancelled = await queue.cancel(job.id, client.ownerId, false)
    if (!cancelled) throw missing()
    res.json({ id: cancelled.id, status: cancelled.status })
  })
  app.use((_req, _res, next) => next(missing()))
  app.use(handleError)
  return app
}

const listenerConfig = z.strictObject({
  port: z.coerce.number().int().min(1).max(65535), host: z.string().refine(value => isIP(value) !== 0),
  clients: z.string().refine(isAbsolute).optional(), key: z.string().refine(isAbsolute),
  cert: z.string().refine(isAbsolute), ca: z.string().refine(isAbsolute),
})

export async function createAppComputeListener(db: Database, compute: ComputeModule, stopping: () => boolean, env: NodeJS.ProcessEnv) {
  if (!env.APP_COMPUTE_CLIENTS_FILE && env.SECURITY_APP_COMPUTE_LISTENER !== '1') return null
  const config = listenerConfig.parse({
    port: env.APP_COMPUTE_PORT ?? '5444', host: env.APP_COMPUTE_HOST ?? '127.0.0.1',
    clients: env.APP_COMPUTE_CLIENTS_FILE, key: env.APP_COMPUTE_KEY_FILE,
    cert: env.APP_COMPUTE_CERT_FILE, ca: env.APP_COMPUTE_CA_FILE,
  })
  const [key, cert, ca] = await Promise.all([readFile(config.key), readFile(config.cert), readFile(config.ca)])
  if (config.clients && (await db.securityInstallation.findFirst())?.computeSource !== 'MANAGED') await loadClients(config.clients)
  const server = createServer({ cert, key, ca, requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.2',
    requestTimeout: 8000, headersTimeout: 5000, keepAliveTimeout: 1500, maxHeaderSize: 8192 },
  createAppComputeApi(db, (reader) => configuredClients(reader ?? db, env), stopping, () => multimodalDeployment(compute), env))
  server.maxConnections = 32
  server.setTimeout(10000, socket => socket.destroy())
  let previous = digest(Buffer.concat([key, cert, ca]))
  const reload = setInterval(() => {
    void Promise.all([readFile(config.key), readFile(config.cert), readFile(config.ca)]).then(([key, cert, ca]) => {
      const current = digest(Buffer.concat([key, cert, ca]))
      if (current === previous) return
      server.setSecureContext({ key, cert, ca, minVersion: 'TLSv1.2' })
      previous = current
    }).catch(() => { /* Keep the last complete bundle while the volume is being updated. */ })
  }, 15000).unref()
  return { server, host: config.host, port: config.port, stopReload: () => clearInterval(reload) }
}

async function loadClients(path: string) {
  const values = clientsSchema.parse(JSON.parse(await readFile(path, 'utf8')))
  if (new Set(values.map(client => client.id)).size !== values.length ||
      new Set(values.map(client => client.tokenSha256)).size !== values.length ||
      new Set(values.map(client => client.certificateSha256)).size !== values.length) throw unauthorized()
  return values
}

async function configuredClients(db: ClientReader, env: NodeJS.ProcessEnv): Promise<Client[]> {
  const current = await db.securityInstallation.findFirst()
  if (env.SECURITY_INSTALLATION_FILE || current?.computeSource === 'MANAGED') await securityBootstrap(db, env).installation()
  if (current?.computeSource !== 'MANAGED') return env.APP_COMPUTE_CLIENTS_FILE ? loadClients(env.APP_COMPUTE_CLIENTS_FILE) : []
  const rows = await db.serviceIdentity.findMany({ where: { kind: 'APP_COMPUTE_CLIENT', state: 'ACTIVE' },
    select: { ref: true, tenant: true, config: true, revision: true, testedRevision: true } })
  const staticClients = rows.flatMap(row => {
    const client = clientConfig.safeParse(row.config)
    return client.success && client.data.id === row.ref && client.data.tenant === row.tenant &&
      row.testedRevision === row.revision ? [client.data] : []
  })
  if (env.SECURITY_APP_COMPUTE_PAIRING_ENABLED !== '1') return staticClients
  const now = new Date()
  const generations = await db.appComputeGeneration.findMany({
    where: { expiresAt: { gt: now }, OR: [{ state: { in: ['CURRENT', 'PREVIOUS'] } }, { state: 'STAGED', confirmBy: { gt: now } }],
      pairing: { approvedAt: { not: null }, service: { state: 'ACTIVE' } } },
    include: { pairing: { include: { service: true } } },
  })
  return [...staticClients, ...generations.flatMap((generation): Client[] => {
    const { pairing } = generation
    const row = pairing.service
    const parsed = pairedPolicy.safeParse(row.config)
    if (!parsed.success || row.testedRevision !== row.revision || !parsed.data.artifacts ||
        parsed.data.artifacts.serviceId !== pairing.serviceId || parsed.data.artifacts.audience !== env.APP_COMPUTE_AUDIENCE ||
        parsed.data.id !== row.ref || parsed.data.tenant !== pairing.tenant || parsed.data.project !== pairing.project ||
        parsed.data.subject !== pairing.subject) return []
    return [{ ...parsed.data, tokenSha256: generation.tokenHash, certificateSha256: generation.fingerprint, staged: generation.state === 'STAGED' }]
  })]
}

export async function putComputeClient(db: Database, client: Client, revision: number, actor: string, env: NodeJS.ProcessEnv, staged = false) {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215906)`
    await securityBootstrap(tx, env).installation()
    if (!await tx.user.findUnique({ where: { id: client.ownerId }, select: { id: true } })) throw invalid()
    const previous = await tx.serviceIdentity.findUnique({ where: { ref: client.id } })
    if ((previous?.revision ?? 0) !== revision || previous && (previous.kind !== 'APP_COMPUTE_CLIENT' ||
        previous.tenant !== client.tenant || previous.state === 'REVOKED')) throw conflict()
    if (!staged && previous) {
      const stored = clientConfig.safeParse(previous.config)
      if (!stored.success || stored.data.version >= client.version) throw conflict()
    }
    const conflicts = await tx.serviceIdentity.findMany({ where: { kind: 'APP_COMPUTE_CLIENT', ref: { not: client.id } }, select: { config: true } })
    if (conflicts.some(row => {
      const value = clientConfig.safeParse(row.config).data
      return value?.tokenSha256 === client.tokenSha256 || value?.certificateSha256 === client.certificateSha256
    })) throw conflict()
    const data = { state: 'PENDING' as const, revision: revision + 1, testedRevision: null, testStatus: null, config: client }
    const result = await tx.serviceIdentity.upsert({ where: { ref: client.id }, update: data, create: {
      ...data, ref: client.id, tenant: client.tenant, kind: 'APP_COMPUTE_CLIENT', name: client.id, zone: 'app-compute',
    }, select: { id: true, revision: true } })
    await audit(tx, 'APP_COMPUTE_CLIENT_STAGED', result.id, result.revision, actor)
    return result
  })
}

export async function importComputeClients(db: Database, stage: boolean, actor: string, env: NodeJS.ProcessEnv) {
  const installation = await securityBootstrap(db, env).installation()
  if (!env.APP_COMPUTE_CLIENTS_FILE || installation.computeSource === 'MANAGED') throw conflict()
  const clients = await loadClients(env.APP_COMPUTE_CLIENTS_FILE)
  if (stage) for (const client of clients) {
    const existing = await db.serviceIdentity.findUnique({ where: { ref: client.id } })
    if (!existing) await putComputeClient(db, client, 0, actor, env, true)
    else if (existing.kind !== 'APP_COMPUTE_CLIENT' || JSON.stringify(clientConfig.safeParse(existing.config).data) !== JSON.stringify(client)) throw conflict()
  }
  return { clients: clients.length, enabled: clients.filter(client => client.enabled).length }
}

export async function activateComputeClients(db: Database, revision: number, actor: string, env: NodeJS.ProcessEnv) {
  const values = env.APP_COMPUTE_CLIENTS_FILE ? await loadClients(env.APP_COMPUTE_CLIENTS_FILE) : []
  await db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215906)`
    const installation = await securityBootstrap(tx, env).installation()
    if (installation.computeSource !== 'LEGACY' || installation.revision !== revision) throw conflict()
    const rows = await tx.serviceIdentity.findMany({ where: { kind: 'APP_COMPUTE_CLIENT', state: 'ACTIVE' } })
    if (values.some(value => value.enabled && !rows.some(row => row.ref === value.id && row.revision === row.testedRevision &&
        JSON.stringify(clientConfig.safeParse(row.config).data) === JSON.stringify(value)))) throw conflict()
    if (await tx.appComputeRequest.count({ where: { job: { status: { in: ['QUEUED', 'WAITING_RESOURCES', 'RUNNING', 'CANCEL_REQUESTED'] } } } })) throw conflict()
    await tx.securityInstallation.update({ where: { id: installation.id }, data: { computeSource: 'MANAGED', revision: { increment: 1 } } })
    await audit(tx, 'APP_COMPUTE_SOURCE_MANAGED', undefined, revision + 1, actor)
  })
}

export function computeClientFromInput(input: z.infer<typeof computeClientInput>): Client {
  const { bearer, ...client } = input
  return { ...client, tokenSha256: digest(bearer) }
}

export async function probeComputeClient(db: Pick<Database, 'user' | 'computeNode'>, raw: unknown) {
  const full = clientConfig.safeParse(raw)
  const client = full.success ? full.data : pairedPolicy.parse(raw)
  if (!client.enabled || !await db.user.findUnique({ where: { id: client.ownerId }, select: { id: true } })) throw invalid()
  if (client.model) {
    const node = await db.computeNode.findUnique({ where: { id: client.model.nodeId } })
    if (!node?.enabled || !inferenceConfiguration(node).models.some(model =>
      model.name === client.model?.name && model.digest === client.model.digest && model.vision === visionVersion &&
      model.kinds.includes('VISION') && model.maxContext >= client.contextTokens && maxOutput(model) >= client.outputTokens)) throw invalid()
  }
  if (!client.model && !client.embedding) throw invalid()
}

export async function approveComputePairing(db: Database, id: string, input: z.infer<typeof approveComputeInput>,
  admin: string, env: NodeJS.ProcessEnv) {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215906)`
    const install = await securityBootstrap(tx, env).installation()
    if (install.computeSource !== 'MANAGED') throw conflict()
    const pairing = await tx.appComputePairing.findUnique({ where: { serviceId: id }, include: { service: true } })
    if (!pairing || pairing.approvedAt || pairing.service.state !== 'PENDING' || pairing.service.revision !== input.revision ||
        pairing.bootstrap !== input.fingerprint || pairing.audience !== env.APP_COMPUTE_AUDIENCE) throw conflict()
    if (pairing.scopes.includes('design-library-tagging') !== Boolean(input.model) ||
        pairing.scopes.includes('design-library-embedding') !== Boolean(input.embedding)) throw invalid()
    const model = input.model
    const client = pairedPolicy.parse({
      id: pairing.service.ref, version: 1, subject: pairing.subject, tenant: pairing.tenant, project: pairing.project, enabled: true,
      ownerId: input.ownerId, artifacts: { serviceId: id, audience: pairing.audience, scopes: pairing.scopes },
      images: [], model, embedding: input.embedding, contextTokens: input.contextTokens, outputTokens: input.outputTokens,
    })
    await probeComputeClient(tx, { ...client, certificateSha256: input.fingerprint, tokenSha256: input.fingerprint })
    await tx.appComputePairing.update({ where: { serviceId: id }, data: { approvedAt: new Date() } })
    await tx.serviceIdentity.update({ where: { id }, data: { state: 'ACTIVE', revision: input.revision + 1,
      testedRevision: input.revision + 1, testStatus: 'VERIFIED', testedAt: new Date(), config: client } })
    await audit(tx, 'APP_COMPUTE_PAIRING_APPROVED', id, input.revision + 1, admin)
    return { id, revision: input.revision + 1 }
  })
}

export async function assertAppComputeLease(db: Database, jobId: string) {
  const request = await db.appComputeRequest.findUnique({ where: { jobId }, include: { job: true } })
  if (!request) return
  const clients = await configuredClients(db, process.env)
  const client = clients.find(entry => entry.id === request.clientId && entry.enabled && !entry.staged)
  if (!client || client.ownerId !== request.job.ownerId) throw unauthorized()
  const selection = parseInferenceRequest(request.job.request)
  if (serviceKey(client, selection) !== request.fingerprint) throw unauthorized()
  if (client.artifacts) {
    const grant = await activeArtifact(db, client, request.sourceItem)
    if (grant.jobId !== jobId) throw unauthorized()
  } else await checkInput(db, client, selection)
}

export function computeArtifactReader(db: Database, files: ReturnType<typeof createFileStore>) {
  return async (ref: import('@ai-harness/shared').ArtifactInputRef, owner: string, jobId?: string) => {
    const grant = jobId && await db.appComputeArtifactGrant.findUnique({ where: { jobId }, select: { id: true } })
    return grant && jobId ? readAppImage(db, jobId, owner, ref) : files.read(ref.id, owner, ref.revision, ref.sha256)
  }
}

export async function cleanupComputeArtifacts(db: Database, id?: string) {
  const now = new Date()
  const expired = { OR: [{ closedAt: { not: null } }, { expiresAt: { lte: now } }] }
  if (!id) {
    await db.appComputeExchange.deleteMany({ where: { expiresAt: { lte: now } } })
    await db.appComputeArtifactGrant.deleteMany({ where: { jobId: null, expiresAt: { lte: new Date(+now - 86_400_000) } } })
  }
  await db.appComputeArtifactGrant.updateMany({ where: { id, ...expired, payload: { not: null } }, data: { payload: null } })
  const jobs = await db.appComputeArtifactGrant.findMany({ where: { id, ...expired, job: { is: { OR: [
    { status: { in: ['QUEUED', 'WAITING_RESOURCES', 'RUNNING'] } }, { payloadUntil: { not: null } },
  ] } } }, select: { jobId: true, ownerId: true }, take: 64 })
  const queue = createJobStore(db, readInferenceConfig())
  for (const grant of jobs) if (grant.jobId) {
    await queue.cancel(grant.jobId, grant.ownerId, false)
    await queue.erase(grant.jobId, grant.ownerId)
  }
}
