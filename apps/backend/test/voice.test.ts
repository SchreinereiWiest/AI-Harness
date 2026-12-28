import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkWav, speechPhrases } from '../src/modules/assistant/voice.js'
import { createTargetPolicy } from '../src/adapters/compute/policy.js'
import { createTargetClient } from '../src/adapters/compute/transport.js'
import { readChat } from '../src/adapters/compute/inference.js'
import { csvCell } from '../../frontend/src/artifactFormatting.js'

function wav(samples: number) {
  const size = samples * 2
  const wave = Buffer.alloc(44 + size)
  wave.write('RIFF', 0)
  wave.writeUInt32LE(36 + size, 4)
  wave.write('WAVEfmt ', 8)
  wave.writeUInt32LE(16, 16)
  wave.writeUInt16LE(1, 20)
  wave.writeUInt16LE(1, 22)
  wave.writeUInt32LE(16000, 24)
  wave.writeUInt32LE(32000, 28)
  wave.writeUInt16LE(2, 32)
  wave.writeUInt16LE(16, 34)
  wave.write('data', 36)
  wave.writeUInt32LE(size, 40)
  return wave
}

test('speech only accepts the pinned WAV and local bridge semantically bounded contract', async () => {
  const format = { contentType: 'audio/wav' as const, encoding: 'pcm_s16le' as const,
    sampleRatesHz: [16000 as const], channels: [1 as const] }
  assert.doesNotThrow(() => checkWav(wav(16000), format, 1))
  assert.throws(() => checkWav(wav(16001), format, 1), { code: 'SPEECH_TOO_LARGE' })
  const damaged = wav(8000)
  damaged.writeUInt32LE(44000, 24)
  assert.throws(() => checkWav(damaged, format, 1), { code: 'SPEECH_INVALID_WAV' })
  const docs = ['# Küchenprojekt', '', 'Die Arbeitsplatte ist bereit.', '| Maß | Einheit |', '|---|---|',
    '| 42 | cm |', '```bash', 'echo skip_me', '```', 'Der Auftrag ist fertig.', 'Unvollständig'].join('\n')
  const phrases = speechPhrases(docs, 70)
  assert.ok(phrases.some((phrase) => phrase.includes('Der Auftrag ist fertig.')))
  assert.ok(phrases.every((phrase) => phrase.length <= 70 && !/skip_me|Unvollständig|\|/.test(phrase)))
  const target = { service: 'speech', url: 'https://speech.example.test', addresses: ['192.0.2.8'], tokenEnv: 'COMPUTE_SECRET_SPEECH' }
  const env = { COMPUTE_SECRET_SPEECH: 'synthetic-fixture' }
  assert.throws(() => createTargetPolicy([{ ...target, url: 'http://speech.example.test' }], [], env))
  assert.throws(() => createTargetPolicy([target], [], {}))
  const client = createTargetClient(createTargetPolicy([target], [], env), 2000, async () => ['127.0.0.1'])
  await assert.rejects(client.speech(target.url, 'health', new AbortController().signal, 1000, async () => ''),
    { state: 'blocked' })
  await assert.rejects(client.speech(target.url + '/foreign', 'health', new AbortController().signal, 1000, async () => ''),
    { state: 'blocked' })
})

test('long streamed output is assembled and checked against the configured token budget', async () => {
  const text = 'Synthetisches Ergebnis zur Küchenplanung. '.repeat(1400)
  async function* frames(total: number) {
    for (let offset = 0; offset < text.length; offset += 4000) {
      yield Buffer.from(JSON.stringify({ done: false, message: { content: text.slice(offset, offset + 4000), thinking: 'hidden' } }) + '\n')
    }
    yield Buffer.from(JSON.stringify({ done: true, done_reason: 'length', eval_count: total, prompt_eval_count: 100 }))
  }
  const received: string[] = []
  const result = await readChat(frames(4096), async (delta) => { received.push(delta) }, { tools: [], output: 4096, context: 16384 })
  assert.equal(result.text, text)
  assert.equal(received.join(''), text)
  assert.equal(result.usage.finishReason, 'length')
  await assert.rejects(readChat(frames(4097), async () => {}, { tools: [], output: 4096, context: 16384 }))
})

test('CSV export quotes spreadsheet formulas and preserves explicit string fields', () => {
  assert.equal(csvCell(' =HYPERLINK("https://example.test")'), '"' + "' =HYPERLINK(" + '""https://example.test""' + ')"')
  assert.equal(csvCell('\t@SUM(1)'), '"\'\t@SUM(1)"')
  assert.equal(csvCell('Küche, Tisch'), '"Küche, Tisch"')
  assert.equal(csvCell('A "B"'), '"A ""B"""')
})
