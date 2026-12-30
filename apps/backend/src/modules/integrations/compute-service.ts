import { createHash, randomUUID } from 'node:crypto'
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
  model: z.strictObject({ nodeId: uuid, name: z.string().min(1).max(256), digest: z.string().min(1).max(256) }).optional(),
  contextTokens: z.number().int().min(2048).max(32768), outputTokens: z.number().int().min(64).max(2048),
  embedding: z.strictObject({ modelDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    space: z.string().max(128), preprocessing: z.string().max(128) }).optional(),
})
type Client = z.infer<typeof clientConfig>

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

export function createAppComputeApi(db: Database, clients: () => Promise<Client[]>, stopping: () => boolean,
  embedding = (): MultimodalDeployment | undefined => undefined) {
  const app = express()
  const queue = createJobStore(db, readInferenceConfig())
  const files = createFileStore(db)
  app.disable('x-powered-by')
  app.use(requestContext)
  app.use('/api/app-compute/v1', async (req, res, next) => {
    if (stopping()) throw unavailable()
    if (!(req.socket instanceof TLSSocket) || !req.socket.authorized || req.headersDistinct.origin ||
        req.headersDistinct.cookie || req.get('Sec-Fetch-Site') || req.headersDistinct.authorization?.length !== 1) throw unauthorized()
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.get('Authorization') ?? '')?.[1]
    const certificate = req.socket.getPeerCertificate()
    const tokenHash = token && digest(token)
    const client = tokenHash && (await clients().catch(() => [])).find(entry => entry.tokenSha256 === tokenHash)
    if (!client || !client.enabled || !certificate.raw || digest(certificate.raw) !== client.certificateSha256) throw unauthorized()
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
    if (embeddingMatches(client, embedding())) available.push(multimodalVersion)
    res.json({ version: 1, dataPolicy: 'LOCAL_ONLY', available,
      pending: [visionVersion, multimodalVersion].filter(version => !available.includes(version)) })
  })

  app.put('/api/app-compute/v1/assets/:id', express.raw({ type: 'image/png', limit: maxImageBytes, inflate: false }), async (req, res) => {
    const client = res.locals.computeService as Client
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
      const deployment = embeddingMatches(client, embedding())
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
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(684215901)`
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
    let selection
    try { selection = parseInferenceRequest(claim.job.request) } catch { throw missing() }
    await checkInput(db, client, selection)
    if (claim.fingerprint !== serviceKey(client, selection)) throw missing()
    return claim.job
  }

  app.get('/api/app-compute/v1/jobs/:id', async (req, res) => {
    const client = res.locals.computeService as Client
    const job = await ownJob(req.params.id, client)
    const result = job.status === 'SUCCEEDED' && job.text && job.payloadUntil && job.payloadUntil > new Date()
      ? job.kind === 'MULTIMODAL_EMBED' ? { metadata: JSON.parse(job.text) as unknown, vectors: job.embeddings }
        : JSON.parse(job.text) as unknown : null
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
  clients: z.string().refine(isAbsolute), key: z.string().refine(isAbsolute),
  cert: z.string().refine(isAbsolute), ca: z.string().refine(isAbsolute),
})

export async function createAppComputeListener(db: Database, compute: ComputeModule, stopping: () => boolean, env: NodeJS.ProcessEnv) {
  if (!env.APP_COMPUTE_CLIENTS_FILE) return null
  const config = listenerConfig.parse({
    port: env.APP_COMPUTE_PORT ?? '5444', host: env.APP_COMPUTE_HOST ?? '127.0.0.1',
    clients: env.APP_COMPUTE_CLIENTS_FILE, key: env.APP_COMPUTE_KEY_FILE,
    cert: env.APP_COMPUTE_CERT_FILE, ca: env.APP_COMPUTE_CA_FILE,
  })
  const [key, cert, ca] = await Promise.all([readFile(config.key), readFile(config.cert), readFile(config.ca)])
  await loadClients(config.clients)
  const server = createServer({ cert, key, ca, requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.2',
    requestTimeout: 8000, headersTimeout: 5000, keepAliveTimeout: 1500, maxHeaderSize: 8192 },
  createAppComputeApi(db, () => loadClients(config.clients), stopping, () => multimodalDeployment(compute)))
  server.maxConnections = 32
  server.setTimeout(10000, socket => socket.destroy())
  return { server, host: config.host, port: config.port }
}

async function loadClients(path: string) {
  const values = clientsSchema.parse(JSON.parse(await readFile(path, 'utf8')))
  if (new Set(values.map(client => client.id)).size !== values.length ||
      new Set(values.map(client => client.tokenSha256)).size !== values.length ||
      new Set(values.map(client => client.certificateSha256)).size !== values.length) throw unauthorized()
  return values
}

export async function assertAppComputeLease(db: Database, jobId: string) {
  const request = await db.appComputeRequest.findUnique({ where: { jobId }, include: { job: true } })
  if (!request) return
  const path = process.env.APP_COMPUTE_CLIENTS_FILE
  if (!path) throw unauthorized()
  const clients = await loadClients(path)
  const client = clients.find(entry => entry.id === request.clientId && entry.enabled)
  if (!client || client.ownerId !== request.job.ownerId) throw unauthorized()
  const selection = parseInferenceRequest(request.job.request)
  if (serviceKey(client, selection) !== request.fingerprint) throw unauthorized()
  await checkInput(db, client, selection)
}
