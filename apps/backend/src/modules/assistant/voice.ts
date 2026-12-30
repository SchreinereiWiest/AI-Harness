import { Router, raw } from 'express'
import { rateLimit } from 'express-rate-limit'
import { z } from 'zod'
import type { SpeechTranscript, VoiceStatus } from '@ai-harness/shared'
import type { Database } from '../../db/client.js'
import { ApiError } from '../../http/errors.js'
import type { createAuth } from '../auth/router.js'
import type { TargetPolicy } from '../../adapters/compute/policy.js'
import { createTargetClient, RemoteFailure } from '../../adapters/compute/transport.js'
import { turnData, authorizedTurn } from '../conversations/store.js'

const maxUpload = 8 * 1024 * 1024
const rate = z.union([z.literal(8000), z.literal(11025), z.literal(12000), z.literal(16000), z.literal(22050),
  z.literal(24000), z.literal(32000), z.literal(44100), z.literal(48000)])
const wavSchema = z.object({
  contentType: z.literal('audio/wav'), encoding: z.literal('pcm_s16le'),
  sampleRatesHz: z.array(rate).min(1).max(9), channels: z.array(z.union([z.literal(1), z.literal(2)])).min(1).max(2),
})
const state = z.enum(['ready', 'unavailable'])
const capsSchema = z.object({
  contract: z.literal('speech-bridge-v1'), version: z.string().regex(/^[A-Za-z0-9_.+-]{1,64}$/),
  status: z.enum(['ready', 'degraded', 'unavailable']),
  stt: z.object({ status: state, input: wavSchema, streaming: z.literal(false) }),
  tts: z.object({ status: state, output: wavSchema, streaming: z.literal(false),
    voice: z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/).nullable() }),
  limits: z.object({
    stt_upload_bytes: z.number().int().min(44).max(maxUpload),
    stt_audio_seconds: z.number().int().min(1).max(120),
    tts_text_chars: z.number().int().min(1).max(4000),
    tts_audio_seconds: z.number().int().min(1).max(120),
    stt_concurrency: z.number().int().min(1).max(16),
    tts_concurrency: z.number().int().min(1).max(16),
    request_timeout_seconds: z.number().int().min(1).max(60),
  }),
})
const health = z.object({ contract: z.literal('speech-bridge-v1'), status: z.literal('ok'), service: z.literal('harness-speech-bridge') })
const transcript = z.object({
  text: z.string().trim().min(1).max(8192), final: z.literal(true), language: z.literal('de').optional(),
  audio: z.object({ durationMs: z.number().nonnegative().max(120000), sampleRateHz: z.literal(16000),
    channels: z.literal(1), encoding: z.literal('pcm_s16le') }),
  timings: z.object({ decodeMs: z.number().nonnegative(), transcriptMs: z.number().nonnegative(), totalMs: z.number().nonnegative() }),
})
type Caps = z.infer<typeof capsSchema>
const unavailable = () => new ApiError(503, 'SPEECH_UNAVAILABLE', 'Speech is unavailable.')
const busy = () => new ApiError(429, 'SPEECH_BUSY', 'Speech capacity is occupied.')
const voiceError = (code: string, status = 400) => new ApiError(status, code, 'The speech operation could not complete.')

async function bytes(body: AsyncIterable<Buffer>) {
  const chunks: Buffer[] = []
  for await (const chunk of body) chunks.push(chunk)
  return Buffer.concat(chunks)
}

function fromJson<T>(schema: z.ZodType<T>, buffer: Buffer) {
  try {
    return schema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer)))
  } catch {
    throw voiceError('SPEECH_INVALID_RESPONSE', 502)
  }
}

export function checkWav(data: Buffer, format: z.infer<typeof wavSchema>, maxSeconds: number) {
  if (data.length < 46 || data.toString('ascii', 0, 4) !== 'RIFF' || data.readUInt32LE(4) !== data.length - 8 ||
      data.toString('ascii', 8, 16) !== 'WAVEfmt ' || data.readUInt32LE(16) !== 16 || data.readUInt16LE(20) !== 1 ||
      data.toString('ascii', 36, 40) !== 'data' || data.readUInt32LE(40) !== data.length - 44) {
    throw voiceError('SPEECH_INVALID_WAV', 415)
  }
  const channels = data.readUInt16LE(22)
  const hz = data.readUInt32LE(24)
  const align = channels * 2
  if (!format.channels.some((value) => value === channels) || !format.sampleRatesHz.some((value) => value === hz) ||
      data.readUInt16LE(32) !== align || data.readUInt16LE(34) !== 16 || data.readUInt32LE(28) !== align * hz ||
      (data.length - 44) % align !== 0) throw voiceError('SPEECH_INVALID_WAV', 415)
  if (data.length - 44 > maxSeconds * hz * align) throw voiceError('SPEECH_TOO_LARGE', 413)
}

export function speechPhrases(answer: string, limit: number) {
  const cleaned = answer.replace(/\x60{3}[\s\S]*?(?:\x60{3}|$)/g, ' ')
    .replace(/^\s*\|.*$/gm, '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '').replace(/<[^>]*>/g, '').replace(/[#*_`~]+/g, '')
    .replace(/\s+/g, ' ').trim()
  const phrases: string[] = []
  const max = Math.min(300, limit)
  if (max < 16) return phrases
  const sentences = new Intl.Segmenter('de', { granularity: 'sentence' }).segment(cleaned)
  let length = 0
  for (const { segment } of sentences) {
    const sentence = segment.trim()
    if (length + sentence.length > 720) break
    if (sentence.length > max) continue
    if (!/[.!?…]["»”’)]?$/.test(sentence)) continue
    phrases.push(sentence)
    length += sentence.length
    if (phrases.length >= 5) break
  }
  if (phrases.length) return phrases
  const fallback = cleaned ? 'Die vollständige Antwort steht im Chat.' : 'Das Ergebnis steht im Chat.'
  return fallback.length <= max ? [fallback] : []
}

function percentile(milliseconds: number[], p: number) {
  const values = milliseconds.sort((a, b) => a - b)
  return values[Math.ceil(p * values.length) - 1] ?? null
}

export function createVoiceRouter(db: Database, auth: ReturnType<typeof createAuth>, policy: TargetPolicy,
  url = process.env.SPEECH_URL?.trim()) {
  const router = Router()
  const client = createTargetClient(policy, 2000)
  let cached: { value: Caps | null; state: string; latency: number; expires: number } | undefined
  let pending: Promise<typeof cached> | undefined
  const operations = new Set<string>()
  const uploads = new Set<string>()
  const operationCounts = { stt: 0, tts: 0 }

  async function discover() {
    if (!url || !await policy.approvedEndpoint('speech', url)) return undefined
    if (cached && cached.expires > Date.now()) return cached
    if (!pending) pending = (async () => {
      const now = performance.now()
      const signal = AbortSignal.timeout(6000)
      try {
        const [live, description] = await Promise.all([
          client.speech(url, 'health', signal, 5000, bytes), client.speech(url, 'capabilities', signal, 5000, bytes),
        ])
        if (live.status !== 200 || description.status !== 200) throw new RemoteFailure('invalid_response')
        fromJson(health, live.value)
        const value = fromJson(capsSchema, description.value)
        return cached = { value, state: value.status, latency: Math.round(performance.now() - now), expires: Date.now() + 5000 }
      } catch (error) {
        return cached = { value: null, state: error instanceof RemoteFailure ? error.state : 'invalid_response',
          latency: Math.round(performance.now() - now), expires: Date.now() + 5000 }
      } finally { pending = undefined }
    })()
    return pending
  }

  async function run<T>(owner: string, kind: 'stt' | 'tts', signal: AbortSignal, payload: Buffer | string,
    caps: Caps, decode: (body: Buffer) => T) {
    if (!url || caps[kind].status !== 'ready') throw unavailable()
    if (operations.has(owner) || operationCounts[kind] >= Math.min(4, caps.limits[kind === 'stt' ? 'stt_concurrency' : 'tts_concurrency'])) throw busy()
    operations.add(owner)
    operationCounts[kind]++
    try {
      const response = await client.speech(url, kind, signal, caps.limits.request_timeout_seconds * 1000 + 3000, bytes, payload)
      if (response.status === 200) return decode(response.value)
      const error = fromJson(z.object({ error: z.object({ code: z.string().max(64) }) }), response.value).error.code
      if (response.status === 429) throw busy()
      if (response.status === 504) throw voiceError('SPEECH_TIMEOUT', 504)
      if (error === 'silence' || error === 'empty_transcript') throw voiceError('SPEECH_SILENCE', 422)
      if (response.status === 413) throw voiceError('SPEECH_TOO_LARGE', 413)
      if (response.status === 415) throw voiceError('SPEECH_INVALID_WAV', 415)
      throw unavailable()
    } catch (error) {
      if (error instanceof ApiError) throw error
      if (error instanceof RemoteFailure && error.state === 'timeout') throw voiceError('SPEECH_TIMEOUT', 504)
      throw unavailable()
    } finally {
      operations.delete(owner)
      operationCounts[kind]--
    }
  }

  router.use(auth.requireSession, rateLimit({ windowMs: 60_000, limit: 90, keyGenerator: (_req, res) => res.locals.user!.id,
    legacyHeaders: false, handler: (_req, _res, next) => next(busy()) }))
  router.use((req, _res, next) => {
    if (Object.keys(req.query).length) throw voiceError('SPEECH_INVALID_REQUEST')
    next()
  })
  router.get('/status', async (_req, res) => {
    const found = await discover()
    const caps = found?.value
    let timings: NonNullable<VoiceStatus['admin']>['timings']
    if (res.locals.user!.role === 'ADMIN') {
      const samples = await db.voiceTurn.findMany({ where: { turnId: { not: null }, createdAt: { gte: new Date(Date.now() - 86400000) } },
        orderBy: { createdAt: 'desc' }, take: 100, select: { sttMs: true, ttsMs: true } })
      const stt = samples.map((row) => row.sttMs)
      const tts = samples.flatMap((row) => row.ttsMs === null ? [] : [row.ttsMs])
      timings = { sttP50: percentile(stt, .5), sttP95: percentile(stt, .95), ttsP50: percentile(tts, .5), ttsP95: percentile(tts, .95) }
    }
    res.json({
      stt: Boolean(caps?.stt.status === 'ready' && caps.stt.input.channels.includes(1) && caps.stt.input.sampleRatesHz.includes(16000)), tts: caps?.tts.status === 'ready', voice: caps?.tts.voice ?? null,
      maxSeconds: Math.min(caps?.limits.stt_audio_seconds ?? 0, 30), maxBytes: caps?.limits.stt_upload_bytes ?? 0,
      ...(res.locals.user!.role === 'ADMIN' ? { admin: { version: caps?.version ?? null, state: found?.state ?? 'unconfigured',
        latencyMs: found?.latency ?? null, sttSlots: caps?.limits.stt_concurrency ?? 0, ttsSlots: caps?.limits.tts_concurrency ?? 0, timings } } : {}),
    } satisfies VoiceStatus)
  })

  router.post('/conversations/:id/stt/:voiceId', async (req, res, next) => {
    const id = z.uuid().safeParse(req.params.id)
    const voice = z.uuid().safeParse(req.params.voiceId)
    if (!id.success || !voice.success || !await db.conversation.findFirst({ where: { id: id.data, ownerId: res.locals.user!.id, archivedAt: null },
      select: { id: true } })) throw voiceError('CONVERSATION_NOT_FOUND', 404)
    if (req.get('Content-Type') !== 'audio/wav' || req.get('Content-Encoding')) throw voiceError('SPEECH_INVALID_WAV', 415)
    const owner = res.locals.user!.id
    if (operations.has(owner) || uploads.has(owner) || uploads.size >= 4) throw busy()
    uploads.add(owner)
    res.once('close', () => uploads.delete(owner))
    next()
  }, raw({ type: 'audio/wav', limit: maxUpload, inflate: false }), async (req, res) => {
    const owner = res.locals.user!.id
    const conversationId = req.params.id as string
    const voiceId = req.params.voiceId as string
    const controller = new AbortController()
    res.on('close', () => controller.abort())
    const caps = (await discover())?.value
    if (!caps) throw unavailable()
    if (!Buffer.isBuffer(req.body) || req.body.length > caps.limits.stt_upload_bytes) throw voiceError('SPEECH_TOO_LARGE', 413)
    checkWav(req.body, caps.stt.input, caps.limits.stt_audio_seconds)
    if (await db.voiceTurn.findUnique({ where: { id: voiceId }, select: { id: true } })) throw voiceError('VOICE_ALREADY_PROCESSED', 409)
    const received = await run(owner, 'stt', controller.signal, req.body, caps, (data) => fromJson(transcript, data))
    if (controller.signal.aborted) return
    await db.voiceTurn.create({ data: { id: voiceId, conversationId, sttMs: Math.round(received.timings.totalMs) } })
    res.json({ voiceId, ...received satisfies SpeechTranscript })
  })

  async function answer(id: unknown, owner: string) {
    const parsed = z.uuid().safeParse(id)
    const row = parsed.success && await db.conversationTurn.findFirst({
      where: { id: parsed.data, conversation: { ownerId: owner } }, include: turnData,
    })
    if (!row) throw voiceError('RESULT_NOT_FOUND', 404)
    const turn = await authorizedTurn(db, row, owner)
    if (turn.status !== 'SUCCEEDED' || !turn.answer) throw voiceError('RESULT_NOT_FOUND', 404)
    return { row, text: turn.answer }
  }

  router.get('/turns/:id/phrases', async (req, res) => {
    const owner = res.locals.user!.id
    const { text } = await answer(req.params.id, owner)
    const caps = (await discover())?.value
    if (!caps || caps.tts.status !== 'ready') throw unavailable()
    res.json({ count: speechPhrases(text, caps.limits.tts_text_chars).length, voice: caps.tts.voice })
  })
  router.post('/turns/:id/phrases/:part', async (req, res) => {
    if (Number(req.get('Content-Length') ?? 0) > 0 || req.get('Transfer-Encoding')) throw voiceError('SPEECH_INVALID_REQUEST')
    const owner = res.locals.user!.id
    const controller = new AbortController()
    res.on('close', () => controller.abort())
    const { row, text } = await answer(req.params.id, owner)
    const caps = (await discover())?.value
    if (!caps || !caps.tts.voice) throw unavailable()
    const part = z.string().regex(/^[0-4]$/).safeParse(req.params.part)
    const phrase = part.success && speechPhrases(text, caps.limits.tts_text_chars)[Number(part.data)]
    if (!phrase || (req.get('X-Voice') && req.get('X-Voice') !== caps.tts.voice)) throw voiceError('SPEECH_INVALID_VOICE')
    const start = performance.now()
    const wave = await run(owner, 'tts', controller.signal, JSON.stringify({ text: phrase, voice: caps.tts.voice }), caps, (data) => {
      checkWav(data, caps.tts.output, caps.limits.tts_audio_seconds)
      return data
    })
    if (controller.signal.aborted) return
    if (row.voice && part.data === '0') await db.voiceTurn.updateMany({ where: { id: row.voice.id },
      data: { ttsMs: Math.round(performance.now() - start) } })
    res.type('audio/wav').send(wave)
  })
  return router
}
