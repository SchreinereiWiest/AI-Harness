import { z } from 'zod'
import type { ArtifactInputRef } from '@ai-harness/shared'
import type { Database } from '../../db/client.js'
import { ApiError } from '../../http/errors.js'

export const visionVersion = 'ollama-vision-v1'
export const visionResult = z.strictObject({
  observations: z.array(z.strictObject({
    category: z.enum(['furniture', 'room', 'material', 'color', 'style', 'feature']),
    label: z.string().trim().min(1).max(64), confidence: z.enum(['low', 'medium', 'high']),
    evidence: z.string().trim().min(1).max(180),
  })).max(16),
})

export async function assertVisionInput(db: Pick<Database, 'resultFile'>, owner: string, image: ArtifactInputRef) {
  const match = await db.resultFile.findFirst({ where: {
    id: image.id, sha256: image.sha256, state: 'READY', expiresAt: { gt: new Date() },
    artifact: { version: image.revision, turn: { conversation: { ownerId: owner } } },
  }, select: { id: true } })
  if (!match) throw new ApiError(404, 'ARTIFACT_FILE_NOT_FOUND', 'The image is unavailable.')
}

