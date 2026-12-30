import type { ArtifactImage } from '@ai-harness/shared'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, open, opendir, unlink } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import type { Database } from '../../db/client.js'
import { ApiError } from '../../http/errors.js'
import { json, queued, running } from '../inference/store.js'
import { checkedPng, maxImageBytes } from './png.js'

const uuid = z.uuid()
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const ttl = 48 * 3600000
const unused = () => ({ NOT: { jobs: { some: { status: { in: [...queued, ...running] } } } } })
const absent = () => new ApiError(404, 'ARTIFACT_FILE_NOT_FOUND', 'The image is unavailable.')
const changed = () => new ApiError(409, 'ARTIFACT_FILE_CHANGED', 'The file does not match the stored revision.')
const off = () => new ApiError(503, 'ARTIFACT_STORAGE_UNAVAILABLE', 'Private artifact storage is unavailable.')
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

async function rootOf(path = process.env.APP_ARTIFACT_ROOT) {
  if (!path || !isAbsolute(path)) throw off()
  const info = await lstat(path).catch(() => null)
  if (!info?.isDirectory() || (info.mode & 0o077) !== 0 ||
      (process.getuid && info.uid !== process.getuid())) throw off()
  return path
}

async function buffer(path: string) {
  const descriptor = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await descriptor.stat()
    if (!info.isFile() || info.size > maxImageBytes) throw absent()
    return await descriptor.readFile()
  } finally { await descriptor.close() }
}

export function createFileStore(db: Database) {
  return {
    async stage(owner: string, turnId: string, id: string, title: string, expected: string, raw: Buffer, provenance?: ArtifactImage['provenance'], expectedResult?: string) {
      if (!uuid.safeParse(id).success || !hash.safeParse(expected).success || expected !== sha256(raw)) {
        throw new ApiError(400, 'ARTIFACT_FILE_HASH', 'The file checksum did not match the upload.')
      }
      const root = await rootOf()
      const image = checkedPng(raw)
      const contentHash = sha256(image.bytes)
      if (expectedResult && contentHash !== expectedResult) {
        throw new ApiError(400, 'ARTIFACT_FILE_HASH', 'The normalized image does not match the authorized revision.')
      }
      await db.$transaction(async tx => {
        await tx.$executeRaw`SELECT id FROM "User" WHERE id = ${owner}::uuid FOR UPDATE`
        const turn = await tx.conversationTurn.findFirst({ where: { id: turnId, conversation: { ownerId: owner } }, select: { id: true } })
        if (!turn) throw absent()
        const previous = await tx.resultFile.findUnique({ where: { id }, include: { artifact: { select: { turnId: true, title: true } } } })
        if (previous) {
          if (previous.artifact.turnId !== turnId) throw absent()
          if (previous.expiresAt <= new Date() || previous.state === 'REMOVING' ||
              previous.sourceHash !== expected || previous.artifact.title !== title) throw changed()
          return
        }
        const [turnCount, userCount] = await Promise.all([
          tx.resultArtifact.count({ where: { turnId } }),
          tx.resultFile.count({ where: { artifact: { turn: { conversation: { ownerId: owner } } } } }),
        ])
        if (turnCount >= 16 || userCount >= 64) throw new ApiError(429, 'ARTIFACT_LIMIT', 'The file storage limit was reached.')
        await tx.resultArtifact.create({ data: {
          id, turnId, title, kind: 'IMAGE',
          revisions: { create: { version: 1, content: json({ kind: 'IMAGE', id, mime: 'image/png',
            sha256: contentHash, byteLength: image.bytes.length, width: image.width, height: image.height, dataPolicy: 'LOCAL_ONLY', provenance }) } },
          file: { create: { id, sourceHash: expected, expiresAt: new Date(Date.now() + ttl) } },
        } })
      })
      const temp = join(root, id + '.' + randomUUID())
      const location = join(root, id)
      const out = await open(temp, 'wx', 0o600)
      try {
        try {
          await out.writeFile(image.bytes)
          await out.sync()
        } finally { await out.close() }
        try {
          await link(temp, location)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || sha256(await buffer(location)) !== contentHash) throw changed()
        }
      } finally { await unlink(temp).catch(() => undefined) }
      const { count } = await db.resultFile.updateMany({ where: { id, state: { in: ['STAGING', 'READY'] }, expiresAt: { gt: new Date() },
        artifact: { turn: { conversation: { ownerId: owner } } } },
        data: { state: 'READY', sha256: contentHash, byteLength: image.bytes.length, width: image.width, height: image.height } })
      if (!count) throw changed()
    },

    async read(id: string, owner: string, at = 1, digest?: string) {
      if (at !== 1 || !uuid.safeParse(id).success) throw absent()
      const row = await db.resultFile.findFirst({ where: { id, state: 'READY', expiresAt: { gt: new Date() },
        artifact: { turn: { conversation: { ownerId: owner } } } } })
      if (!row?.sha256 || (digest && row.sha256 !== digest)) throw absent()
      const raw = await buffer(join(await rootOf(), id)).catch(() => { throw absent() })
      if (raw.length !== row.byteLength || sha256(raw) !== row.sha256) throw absent()
      return raw
    },

    async purge(id: string, owner?: string) {
      const row = await db.resultFile.findFirst({ where: {
        id, ...(owner ? { artifact: { turn: { conversation: { ownerId: owner } } } } : { expiresAt: { lte: new Date() }, ...unused() }),
      } })
      if (!row) throw absent()
      const root = await rootOf()
      const claimed = await db.resultFile.updateMany({ where: { id, ...(owner ? {} : unused()) }, data: { state: 'REMOVING' } })
      if (!claimed.count) throw absent()
      await unlink(join(root, id)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw off()
      })
      await db.$transaction(async tx => {
        await tx.resultFile.deleteMany({ where: { id, state: 'REMOVING' } })
        await tx.resultArtifact.deleteMany({ where: { id: row.artifactId, kind: 'IMAGE' } })
      })
    },

    async expire() {
      if (!process.env.APP_ARTIFACT_ROOT) return
      const rows = await db.resultFile.findMany({ where: { expiresAt: { lte: new Date() }, ...unused() }, take: 16, select: { id: true } })
      for (const { id } of rows) await this.purge(id).catch(() => undefined)
      const root = await rootOf()
      for await (const entry of await opendir(root)) {
        const [id, temp, extra] = entry.name.split('.')
        if (!entry.isFile() || !uuid.safeParse(id).success ||
            (temp !== undefined && !uuid.safeParse(temp).success) || extra !== undefined) continue
        const location = join(root, entry.name)
        const info = await lstat(location).catch(() => null)
        if (!info || Date.now() - info.mtimeMs < 3600000) continue
        if (!temp && await db.resultFile.findUnique({ where: { id }, select: { id: true } })) continue
        await unlink(location).catch(() => undefined)
      }
    },
  }
}
