import { Router, json as body, raw } from 'express'
import { z } from 'zod'
import type { Artifact, ArtifactContent } from '@ai-harness/shared'
import type { Database } from '../../db/client.js'
import { ApiError } from '../../http/errors.js'
import type { createAuth } from '../auth/router.js'
import type { Tx } from '../agents/store.js'
import { turnData, authorizedTurn } from '../conversations/store.js'
import { createFileStore } from './files.js'
import { maxImageBytes } from './png.js'
import { json } from '../inference/store.js'

const uuid = z.uuid()
const cell = z.string().max(512)
const plainText = z.string().min(1).max(262144).refine((value) => Buffer.byteLength(value) <= 262144)
const contentSchema = z.union([
  z.strictObject({ kind: z.enum(['MARKDOWN', 'DRAFT', 'CODE']), text: plainText }),
  z.strictObject({ kind: z.literal('TABLE'), columns: z.array(cell).min(1).max(16),
    rows: z.array(z.array(cell).min(1).max(16)).max(150) })
    .refine(({ columns, rows }) => rows.every((row) => row.length === columns.length)),
  z.strictObject({ kind: z.literal('LIST'), items: z.array(cell).min(1).max(150) }),
]).refine((content) => Buffer.byteLength(JSON.stringify(content)) <= 300000)
const storedContent = z.union([contentSchema, z.strictObject({
  kind: z.literal('IMAGE'), id: uuid, mime: z.literal('image/png'), sha256: z.string().regex(/^[a-f0-9]{64}$/),
  byteLength: z.number().int().positive().max(maxImageBytes), width: z.number().int().min(1).max(2048),
  height: z.number().int().min(1).max(2048), dataPolicy: z.literal('LOCAL_ONLY'),
  provenance: z.strictObject({ id: uuid, templateHash: z.string().length(64), seed: z.number().int().nonnegative(),
    width: z.number().int().positive(), height: z.number().int().positive(),
    sourceRevision: z.string().length(40), checkpointSha256: z.string().length(64) }).optional(),
})])
const title = z.string().trim().min(1).max(100)
const missing = () => new ApiError(404, 'RESULT_NOT_FOUND', 'The result is unavailable.')
const changed = () => new ApiError(409, 'ARTIFACT_CHANGED', 'The result has a newer version.')

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) throw new ApiError(400, 'INVALID_ARTIFACT', 'Invalid artifact or content limit.')
  return result.data
}

async function source(db: Database | Tx, id: string, ownerId: string) {
  const row = await db.conversationTurn.findFirst({ where: { id, conversation: { ownerId } }, include: turnData })
  if (!row) throw missing()
  const turn = await authorizedTurn(db, row, ownerId)
  if (!turn.answer || turn.status !== 'SUCCEEDED') throw missing()
  return { row, turn, fields: {
    turnId: row.id, conversationId: row.conversationId, task: turn.task, createdAt: row.createdAt.toISOString(),
  } }
}

export async function ownedArtifact(db: Database | Tx, id: string, owner: string, at?: number): Promise<Artifact> {
  const saved = await db.resultArtifact.findFirst({ where: { id, turn: { conversation: { ownerId: owner } } },
    include: { file: true, revisions: { orderBy: { version: 'desc' }, select: { version: true } } } })
  const { row, turn, fields } = await source(db, saved?.turnId ?? id, owner)
  if (!saved) {
    if (row.resultHidden || (at && at !== 1)) throw missing()
    return { id, title: 'Assistant-Antwort', ...fields, version: 1, versions: [1], original: true,
      content: { kind: 'MARKDOWN', text: turn.answer! } }
  }
  if (saved.kind === 'IMAGE' && (saved.file?.state !== 'READY' || saved.file.expiresAt <= new Date())) throw missing()
  const revision = await db.resultRevision.findUnique({ where: { artifactId_version: { artifactId: id, version: at ?? saved.version } } })
  if (!revision) throw missing()
  return { id, title: saved.title, ...fields, createdAt: saved.createdAt.toISOString(), version: revision.version,
    versions: saved.revisions.map(({ version }) => version), original: false, content: parse(storedContent, revision.content) }
}

export function createArtifactsRouter(db: Database, auth: ReturnType<typeof createAuth>) {
  const router = Router()
  const files = createFileStore(db)
  router.use(auth.requireSession, body({ limit: '320kb' }))

  router.get('/file-capabilities', (_req, res) => res.json({ png: Boolean(process.env.APP_ARTIFACT_ROOT) }))
  router.get('/files/:id', async (req, res) => {
    const bytes = await files.read(parse(uuid, req.params.id), res.locals.user!.id)
    res.set({ 'Content-Type': 'image/png', 'Content-Security-Policy': "default-src 'none'", 'Cache-Control': 'private, no-store' })
    res.send(bytes)
  })
  router.post('/turns/:turn/files/:id', raw({ type: 'image/png', limit: maxImageBytes, inflate: false }), async (req, res) => {
    if (!Buffer.isBuffer(req.body)) throw new ApiError(415, 'ARTIFACT_IMAGE_TYPE', 'The upload must be an image/png.')
    const owner = res.locals.user!.id
    const turn = parse(uuid, req.params.turn)
    const id = parse(uuid, req.params.id)
    const query = parse(z.strictObject({ title }), req.query)
    await source(db, turn, owner)
    await files.stage(owner, turn, id, query.title, req.get('X-Content-Sha256') ?? '', req.body)
    res.status(201).json(await ownedArtifact(db, id, owner))
  })
  router.get('/turns/:turn', async (req, res) => {
    const owner = res.locals.user!.id
    const { row } = await source(db, parse(uuid, req.params.turn), owner)
    const saved = await db.resultArtifact.findMany({ where: { turnId: row.id, OR: [{ kind: { not: 'IMAGE' } }, { file: { state: 'READY', expiresAt: { gt: new Date() } } }] }, orderBy: { createdAt: 'asc' }, take: 16,
      select: { id: true, title: true, kind: true, version: true } })
    res.json([...(row.resultHidden ? [] : [{ id: row.id, title: 'Assistant-Antwort', kind: 'MARKDOWN', version: 1 }]), ...saved])
  })
  router.post('/turns/:turn', async (req, res) => {
    const owner = res.locals.user!.id
    const input = parse(z.strictObject({ id: uuid, title, content: contentSchema }), req.body)
    const { row } = await source(db, parse(uuid, req.params.turn), owner)
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM "ConversationTurn" WHERE id = ${row.id}::uuid FOR UPDATE`
      const previous = await tx.resultArtifact.findUnique({ where: { id: input.id }, include: { revisions: { where: { version: 1 } } } })
      if (previous) {
        if (previous.turnId !== row.id) throw missing()
        if (previous.title !== input.title || JSON.stringify(parse(contentSchema, previous.revisions[0]?.content)) !== JSON.stringify(input.content)) throw changed()
        return
      }
      if (await tx.resultArtifact.count({ where: { turnId: row.id } }) >= 16) {
        throw new ApiError(429, 'ARTIFACT_LIMIT', 'This turn already has the maximum number of results.')
      }
      await tx.resultArtifact.create({ data: { id: input.id, turnId: row.id, title: input.title, kind: input.content.kind,
        revisions: { create: { version: 1, content: json(input.content) } } } })
    })
    res.status(201).json(await ownedArtifact(db, input.id, owner))
  })
  router.get('/:id', async (req, res) => {
    const version = parse(z.strictObject({ version: z.coerce.number().int().min(1).max(30).optional() }), req.query)
    res.json(await ownedArtifact(db, parse(uuid, req.params.id), res.locals.user!.id, version.version))
  })
  router.put('/:id', async (req, res) => {
    const owner = res.locals.user!.id
    const id = parse(uuid, req.params.id)
    const current = await ownedArtifact(db, id, owner)
    const input = parse(z.strictObject({ version: z.number().int().min(1).max(29), content: contentSchema }), req.body)
    if (current.original || current.content.kind !== input.content.kind || current.content.kind !== 'DRAFT') throw changed()
    await db.$transaction(async (tx) => {
      const updated = await tx.resultArtifact.updateMany({ where: { id, version: input.version, turn: { conversation: { ownerId: owner } } },
        data: { version: { increment: 1 } } })
      if (!updated.count) throw changed()
      await tx.resultRevision.create({ data: { artifactId: id, version: input.version + 1, content: json(input.content) } })
    })
    res.json(await ownedArtifact(db, id, owner))
  })
  router.delete('/:id', async (req, res) => {
    const id = parse(uuid, req.params.id)
    const owner = res.locals.user!.id
    const current = await ownedArtifact(db, id, owner)
    if (current.original) await db.conversationTurn.updateMany({ where: { id, conversation: { ownerId: owner } }, data: { resultHidden: true } })
    else if (current.content.kind === 'IMAGE') await files.purge(id, owner)
    else await db.resultArtifact.deleteMany({ where: { id, turn: { conversation: { ownerId: owner } } } })
    res.sendStatus(204)
  })
  return router
}

export function artifactText(content: ArtifactContent) {
  if ('text' in content) return content.text
  if (content.kind === 'IMAGE') throw new ApiError(422, 'ARTIFACT_IMAGE_CONTEXT', 'Create a vision job for an image reference.')
  if (content.kind === 'LIST') return content.items.join('\n')
  return [content.columns, ...content.rows].map((row) => row.join('\t')).join('\n')
}
