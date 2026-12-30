import { createHash } from 'node:crypto'
import { z } from 'zod'
import { checkedPng } from '../../modules/assistant/png.js'
import { decodeBody, RemoteFailure, type TargetClient } from './transport.js'

export const comfySourceRevision = '81ede5430d11d1b4020e8bf0d84fbf990896696e'
const renderVersion = 'comfy-text-to-image-v1'
const uuid = z.uuid().refine(value => value === value.toLowerCase())
const sha256 = z.string().regex(/^[a-f0-9]{64}$/)

export const renderTemplate = z.strictObject({
  version: z.literal(renderVersion), sourceRevision: z.literal(comfySourceRevision),
  providerVersion: z.string().regex(/^\d+\.\d+\.\d+([+.-][A-Za-z0-9.-]+)?$/).max(64),
  checkpoint: z.string().regex(/^[A-Za-z0-9_.-]+\.safetensors$/).max(120),
  checkpointSha256: sha256,
  estimatedMiB: z.number().int().min(1024).max(65536),
})

const parameters = z.strictObject({
  prompt: z.string().trim().min(1).max(1000),
  seed: z.number().int().min(0).max(2 ** 32 - 1),
  size: z.enum(['512x512', '512x768', '768x512']),
  steps: z.number().int().min(8).max(28),
})

const image = z.strictObject({
  filename: z.string().max(120), subfolder: z.literal(''), type: z.literal('output'),
})
const history = z.object({
  status: z.object({ status_str: z.enum(['success', 'error']), completed: z.boolean() }),
  outputs: z.record(z.string().max(16), z.object({ images: z.array(image).max(1).optional() })),
})
type Template = z.infer<typeof renderTemplate>

function parse<S extends z.ZodType>(schema: S, raw: unknown): z.infer<S> {
  const valid = schema.safeParse(raw)
  if (!valid.success) throw new RemoteFailure('invalid_response')
  return valid.data
}

function json(raw: string): unknown {
  try { return JSON.parse(raw) } catch { throw new RemoteFailure('invalid_response') }
}

function prefix(id: string) { return 'harness_' + id.replaceAll('-', '') }

export function buildRender(template: Template, id: string, value: unknown) {
  const approved = parse(renderTemplate, template)
  const request = parse(parameters, value)
  parse(uuid, id)
  const [width, height] = request.size.split('x').map(Number)
  return {
    templateHash: createHash('sha256').update(JSON.stringify(approved)).digest('hex'),
    seed: request.seed, width, height,
    body: {
      prompt_id: id, client_id: id,
      prompt: {
        '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: approved.checkpoint } },
        '2': { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 1], text: request.prompt } },
        '3': { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 1], text: '' } },
        '4': { class_type: 'EmptyLatentImage', inputs: { width, height, batch_size: 1 } },
        '5': { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['2', 0], negative: ['3', 0],
          latent_image: ['4', 0], seed: request.seed, steps: request.steps, cfg: 7, sampler_name: 'euler', scheduler: 'normal', denoise: 1 } },
        '6': { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
        '7': { class_type: 'SaveImage', inputs: { images: ['6', 0], filename_prefix: prefix(id) } },
      },
    },
  }
}

export function createComfyProvider(client: Pick<TargetClient, 'comfy'>, url: string, input: Template) {
  const template = parse(renderTemplate, input)
  const providerId = createHash('sha256').update(JSON.stringify(template)).digest('hex')
  const jsonBody = async (body: AsyncIterable<Buffer>) => json(await decodeBody(body))
  type Receipt = { id: string; templateHash: string; seed: number; width: number; height: number }
  async function check(signal: AbortSignal) {
    const { value } = await client.comfy(url, { name: 'health' }, signal, jsonBody)
    const result = parse(z.object({ system: z.object({ comfyui_version: z.string().max(64) }) }), value)
    if (result.system.comfyui_version !== template.providerVersion) throw new RemoteFailure('blocked')
  }
  function validateReceipt(receipt: Receipt) {
    parse(uuid, receipt.id)
    if (receipt.templateHash !== providerId) throw new RemoteFailure('blocked')
  }
  return {
    check,
    async submit(id: string, args: unknown, signal: AbortSignal, dispatch: () => void = () => {}): Promise<Receipt> {
      const { body, ...receipt } = buildRender(template, id, args)
      await check(signal)
      dispatch()
      const { value } = await client.comfy(url, { name: 'submit', prompt: body }, signal, jsonBody)
      const result = parse(z.object({ prompt_id: uuid, number: z.number().finite().nonnegative() }), value)
      if (result.prompt_id !== id) throw new RemoteFailure('invalid_response')
      return { id, ...receipt }
    },
    async status(receipt: Receipt, signal: AbortSignal) {
      validateReceipt(receipt)
      const { value } = await client.comfy(url, { name: 'history', id: receipt.id }, signal, jsonBody)
      const log = parse(z.record(uuid, history), value)
      if (Object.keys(log).some(id => id !== receipt.id)) throw new RemoteFailure('invalid_response')
      const row = log[receipt.id]
      if (!row) return { state: 'unknown' } as const
      if (row.status.status_str === 'error') return { state: 'failed' } as const
      const result = row.outputs['7']?.images?.[0]
      if (!row.status.completed || !result || !result.filename.startsWith(prefix(receipt.id) + '_')) {
        throw new RemoteFailure('invalid_response')
      }
      return { state: 'completed', filename: result.filename } as const
    },
    async artifact(receipt: Receipt, signal: AbortSignal) {
      const status = await this.status(receipt, signal)
      if (status.state !== 'completed') throw new RemoteFailure('blocked')
      const { value } = await client.comfy(url, { name: 'image', id: receipt.id, filename: status.filename }, signal, async body => {
        const chunks: Buffer[] = []
        for await (const chunk of body) chunks.push(chunk)
        return checkedPng(Buffer.concat(chunks))
      })
      if (value.width !== receipt.width || value.height !== receipt.height) throw new RemoteFailure('invalid_response')
      return { ...value, mime: 'image/png', dataPolicy: 'LOCAL_ONLY', provenance: {
        ...receipt, sourceRevision: template.sourceRevision, checkpointSha256: template.checkpointSha256,
      }, sha256: createHash('sha256').update(value.bytes).digest('hex') }
    },
  }
}
