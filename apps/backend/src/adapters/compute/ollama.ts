import { z } from 'zod'
import { RemoteFailure, type TargetClient } from './transport.js'

const text = z.string().trim().min(1).max(256)
const optionalText = z.string().trim().max(256).nullish().transform((value) => value || null)
const optionalSize = z.number().int().nonnegative().nullish()
const capabilities = z.array(text).max(32).nullish()
const modelSchema = z.object({
  name: optionalText,
  model: optionalText,
  digest: optionalText,
  size: optionalSize,
  size_vram: optionalSize,
  context_length: optionalSize,
  expires_at: z.iso.datetime({ offset: true }).nullish(),
  capabilities,
  details: z.object({ family: optionalText, quantization_level: optionalText }).nullish(),
}).refine((value) => value.name || value.model)

const versionSchema = z.object({ version: text })
const modelsSchema = z.object({ models: z.array(modelSchema).max(2048) })

function parseJson<T>(body: string, schema: z.ZodType<T>): T {
  try {
    const json: unknown = JSON.parse(body)
    return schema.parse(json)
  } catch {
    throw new RemoteFailure('invalid_response')
  }
}

export interface CatalogEntry {
  name: string
  digest: string | null
  family: string | null
  quantization: string | null
  capabilities: string[] | null
  diskBytes: number | null
}

export interface RunningEntry extends Omit<CatalogEntry, 'diskBytes'> {
  vramBytes: number | null
  contextLength: number | null
  expiresAt?: string | null
}

function identity(model: z.infer<typeof modelSchema>) {
  return {
    name: (model.name ?? model.model)!,
    digest: model.digest ?? null,
    family: model.details?.family ?? null,
    quantization: model.details?.quantization_level ?? null,
    capabilities: model.capabilities ?? null,
  }
}

export function createOllamaAdapter(client: TargetClient) {
  return {
    async version(url: string, signal: AbortSignal) {
      return parseJson(await client.read(url, 'version', signal), versionSchema).version
    },
    async catalog(url: string, signal: AbortSignal): Promise<CatalogEntry[]> {
      const { models } = parseJson(await client.read(url, 'catalog', signal), modelsSchema)
      return models.map((model) => ({ ...identity(model), diskBytes: model.size ?? null }))
    },
    async running(url: string, signal: AbortSignal): Promise<RunningEntry[]> {
      const { models } = parseJson(await client.read(url, 'running', signal), modelsSchema)
      // size_vram gehört zum Modellprozess und erlaubt keine Zuordnung zu einzelnen GPUs.
      return models.map((model) => ({
        ...identity(model), vramBytes: model.size_vram ?? null, contextLength: model.context_length ?? null,
        expiresAt: model.expires_at ?? null,
      }))
    },
  }
}
