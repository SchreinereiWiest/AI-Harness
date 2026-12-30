import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { setTimeout as wait } from 'node:timers/promises'
import { test } from 'node:test'
import type { InferenceRequest } from '@ai-harness/shared'
import { createApp } from '../src/app.js'
import { createDatabase } from '../src/db/client.js'
import { hashPassword } from '../src/modules/auth/password.js'
import { createCompute } from '../src/modules/compute/index.js'
import { readComputeConfig } from '../src/modules/compute/config.js'
import { createComputeMonitor } from '../src/modules/compute/monitor.js'
import { parseNvidiaMetrics } from '../src/adapters/compute/nvidia.js'
import { comfySourceRevision } from '../src/adapters/compute/comfy.js'
import { createTargetPolicy } from '../src/adapters/compute/policy.js'
import { createTargetClient } from '../src/adapters/compute/transport.js'
import { createOllamaInference, readChat, readEmbeddings, type InferenceProvider } from '../src/adapters/compute/inference.js'
import { readInferenceConfig, parseInferenceRequest } from '../src/modules/inference/validation.js'
import { createJobStore } from '../src/modules/inference/store.js'
import { routeJob, snapshots } from '../src/modules/inference/routing.js'
import { createWorker } from '../src/modules/inference/worker.js'

async function* payload(...chunks: string[]) {
  for (const chunk of chunks) yield Buffer.from(chunk)
}

test('Inference parses split frames, hides thinking, normalizes usage, and requires a complete response', async () => {
  const visible: string[] = []
  const result = await readChat(payload(
    '{"done":false,"message":{"content":"Hel',
    'lo ","thinking":"private"}}\n{"done":false,"message":{"content":"world"}}\n',
    '{"done":true,"eval_count":20,"eval_duration":2000000000,"prompt_eval_count":5,"prompt_eval_duration":500000000,"load_duration":250000000}',
  ), async (text) => { visible.push(text) })
  assert.equal(result.text, 'Hello world')
  assert.deepEqual(visible, ['Hello ', 'world'])
  assert.equal(result.usage.outputPerSecond, 10)
  assert.equal(result.usage.promptPerSecond, 10)
  assert.equal(result.usage.loadMs, 250)
  await assert.rejects(readChat(payload('{"done":false,"message":{"content":"partial"}}'), async () => {}))
  await assert.rejects(readChat(payload('{"error":"private"}'), async () => {}))
  await assert.rejects(readChat(payload('{"done":true,"message":{"tool_calls":[{}]}}'), async () => {}))
  await assert.rejects(readChat(payload('{"done":true}\n{"done":true}'), async () => {}))
  const embedding = await readEmbeddings(payload('{"embeddings":[[0,1],[2,3]],"total_duration":1000000000}'), 2)
  assert.deepEqual(embedding.embeddings, [[0, 1], [2, 3]])
  assert.equal(embedding.usage.providerMs, 1000)
  await assert.rejects(readEmbeddings(payload('{"embeddings":[[0,1],[2]]}'), 2))
})

test('inference requires a dedicated authenticated HTTPS rule and bounded provider-neutral input', async () => {
  const host = '192.0.2.10'
  const url = 'https://compute.example.test/run'
  assert.throws(() => createTargetPolicy([{ service: 'inference', url, addresses: [host] }], [], {}))
  const rule = { service: 'inference', url, addresses: [host], tokenEnv: 'COMPUTE_SECRET_TEST' }
  const env = { COMPUTE_SECRET_TEST: 'fixture-private' }
  assert.throws(() => createTargetPolicy([{ ...rule, url: 'http://compute.example.test/run' }], [], env))
  const policy = createTargetPolicy([{ service: 'ollama', url, addresses: [host] }], [], {})
  let resolved = false
  const client = createTargetClient(policy, 1000, async () => { resolved = true; return [host] })
  await assert.rejects(client.infer(url, 'chat', {}, new AbortController().signal,
    { total: 250, connect: 200, idle: 200 }, async () => '', () => {}), { state: 'blocked' })
  assert.equal(resolved, false)
  const base = { model: { name: 'fixture:local', digest: 'digest', nodeId: randomUUID() }, routing: 'MANUAL', contextTokens: 1024 }
  assert.deepEqual(parseInferenceRequest({ ...base, kind: 'EMBED', input: 'text' }), { ...base, kind: 'EMBED', input: ['text'] })
  assert.throws(() => parseInferenceRequest({ ...base, kind: 'EMBED', input: 'x'.repeat(1025) }))
  assert.throws(() => parseInferenceRequest({ ...base, kind: 'EMBED', input: 'text', options: { num_gpu: 0 } }))
  assert.throws(() => parseInferenceRequest({ ...base, kind: 'EMBED', input: 'text', keep_alive: -1 }))
  assert.throws(() => parseInferenceRequest({ ...base, kind: 'CHAT', messages: [{ role: 'user', content: 'text' }], outputTokens: 1024 }))
})

test('only the operator-bound Ollama target can use configured residency and the embed wire stays bounded', async () => {
  const host = '192.0.2.10'
  const url = 'https://compute.example.test/run'
  const inventoryUrl = 'https://compute.example.test/inventory'
  const inventory = { service: 'ollama', url: inventoryUrl, addresses: [host] }
  const inference = { service: 'inference', url, addresses: [host], tokenEnv: 'COMPUTE_SECRET_TEST',
    ollamaResidency: { inventoryUrl, version: '0.40.3' } }
  const env = { COMPUTE_SECRET_TEST: 'fixture-private' }
  assert.throws(() => createTargetPolicy([inference], [], env))
  assert.throws(() => createTargetPolicy([inventory, inference, { ...inference, url: url + '/alias' }], [], env))
  const policy = createTargetPolicy([inventory, inference], [], env)
  assert.equal(policy.ollamaResidency(url, inventoryUrl)?.version, '0.40.3')
  assert.equal(policy.ollamaResidency(url, inventoryUrl + '/other'), undefined)
  const unmanaged = createTargetClient(createTargetPolicy([{ ...inference, ollamaResidency: undefined }], [], env), 1000)
  await assert.rejects(unmanaged.infer(url, 'embed', { keep_alive: 10 }, new AbortController().signal,
    { total: 250 }, async () => '', () => assert.fail('Unexpected dispatch')), { state: 'blocked' })

  const wire: Array<{ operation: string; body: object }> = []
  const provider = createOllamaInference({
    async infer(_url, operation, body, _signal, _budget, consume, dispatched) {
      wire.push({ operation, body })
      dispatched()
      return consume(payload('{"embeddings":[[0,1]]}'))
    },
  }, readInferenceConfig({}))
  const input: InferenceRequest = { kind: 'EMBED', contextTokens: 1024, routing: 'MANUAL',
    model: { name: 'fixture:embedding', digest: 'embed-digest', nodeId: randomUUID() }, input: ['fixture'] }
  const hooks = { delta: async () => {}, dispatched() {} }
  const signal = new AbortController().signal
  await provider.execute(url, input.model.name, input, signal, hooks)
  await provider.execute(url, input.model.name, input, signal, hooks, { keepAliveSeconds: 10 })
  await assert.rejects(provider.execute(url, input.model.name, input, signal, hooks, { keepAliveSeconds: -1 }), { state: 'blocked' })
  await assert.rejects(provider.execute(url, input.model.name, input, signal, hooks, { keepAliveSeconds: 31 }), { state: 'blocked' })
  const body = { model: input.model.name, input: input.input, truncate: false, options: { num_ctx: 1024 } }
  assert.deepEqual(wire, [{ operation: 'embed', body }, { operation: 'embed', body: { ...body, keep_alive: 10 } }])
})

const testDatabase = process.env.TEST_DATABASE_URL
const origin = 'http://harness.example.test'
const inventory = { name: 'fixture:local', digest: 'digest', family: null, quantization: null, capabilities: null }

test('database and API handle parallel claims, routing, cancellation, ownership, SSE and retention', {
  skip: !testDatabase && 'Set TEST_DATABASE_URL to an isolated migrated PostgreSQL instance.',
  timeout: 35000,
}, async (t) => {
  assert.ok(testDatabase)
  const db = createDatabase(testDatabase)
  const config = readInferenceConfig({ INFERENCE_WORKER_SLOTS: '2' })
  const store = createJobStore(db, config)
  const password = 'Synthetic-inference-fixture-80'
  const passwordHash = await hashPassword(password)
  const owner = await db.user.create({ data: { email: `${randomUUID()}@example.test`, passwordHash } })
  const stranger = await db.user.create({ data: { email: `${randomUUID()}@example.test`, passwordHash } })
  const admin = await db.user.create({ data: { email: `${randomUUID()}@example.test`, passwordHash, role: 'ADMIN' } })
  const url = 'https://compute.example.test/inference'
  const monitoring = readComputeConfig({ COMPUTE_TARGETS: JSON.stringify([
    { service: 'inference', url, addresses: ['192.0.2.10'], tokenEnv: 'COMPUTE_SECRET_TEST' },
  ]), COMPUTE_SECRET_TEST: 'fixture-secret' })
  const fixtures = {
    enabled: true, inferenceEnabled: true, inferenceUrl: url,
    ollamaUrl: 'http://192.0.2.10:11434', telemetryUrl: 'http://192.0.2.10:9835',
    inferenceModels: [{ name: inventory.name, kinds: ['CHAT', 'EMBED'], maxContext: 2048, memoryMiB: 1024, residentMiB: 512 }],
  }
  const node = await db.computeNode.create({ data: { ...fixtures, name: 'Fixture one' } })
  const alternate = await db.computeNode.create({ data: { ...fixtures, name: 'Fixture two', ollamaUrl: 'http://192.0.2.11:11434' } })
  const setup = createCompute(db, monitoring)
  const gpu = 'c7a2c6e8-e8f0-4b6c-a9cd-6aba97a294a1'
  const monitor = createComputeMonitor(() => setup.registry.list(), {
    version: async () => 'mock',
    catalog: async () => [{ ...inventory, diskBytes: 123 }],
    running: async (target) => target === alternate.ollamaUrl ? [{ ...inventory, vramBytes: 100, contextLength: 1024 }] : [],
  }, async () => parseNvidiaMetrics([
    `nvidia_smi_gpu_info{uuid="${gpu}",name="Fixture"} 1`,
    `nvidia_smi_utilization_gpu_ratio{uuid="${gpu}"} 0`,
    `nvidia_smi_memory_free_bytes{uuid="${gpu}"} 8589934592`,
    `nvidia_smi_memory_total_bytes{uuid="${gpu}"} 8589934592`,
  ].join('\n')), monitoring)
  const compute = { ...setup, monitor }
  const apiConfig = { NODE_ENV: 'test' as const, HOST: '127.0.0.1', PORT: 5100,
    DATABASE_URL: testDatabase, APP_ORIGIN: origin, SESSION_TTL_HOURS: 1 }
  const server = createApp(apiConfig, db, () => false, compute).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`
  let started = 0
  let worker: ReturnType<typeof createWorker> | undefined
  const provider: InferenceProvider = {
    capabilities: ['CHAT', 'EMBED'],
    async execute(_url, _model, input, signal, hooks) {
      started++
      hooks.dispatched()
      if (input.kind === 'CHAT') await hooks.delta('Visible answer')
      await wait(input.kind === 'EMBED' ? 100 : 1750, undefined, { signal })
      return input.kind === 'CHAT'
        ? readChat(payload('{"done":true,"message":{"content":"Visible answer"},"eval_count":8,"eval_duration":1000000000}'), async () => {})
        : readEmbeddings(payload('{"embeddings":[[1,2]]}'), 1)
    },
  }
  t.after(async () => {
    await worker?.stop()
    await monitor.stop()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await db.inferenceJob.deleteMany({ where: { ownerId: owner.id } })
    await db.user.deleteMany({ where: { id: { in: [owner.id, stranger.id, admin.id] } } })
    await db.computeNode.deleteMany({ where: { id: { in: [node.id, alternate.id] } } })
    await db.$disconnect()
  })

  const input: InferenceRequest = {
    kind: 'CHAT', model: { nodeId: node.id, name: inventory.name, digest: inventory.digest }, routing: 'MANUAL',
    contextTokens: 1024, outputTokens: 64, messages: [{ role: 'user', content: 'Synthetic prompt' }],
  }
  const key = randomUUID()
  const [a, b] = await Promise.all([store.enqueue(owner.id, key, input), store.enqueue(owner.id, key, input)])
  assert.equal(a.id, b.id)
  await assert.rejects(store.enqueue(owner.id, key, { ...input, outputTokens: 12 }), { code: 'IDEMPOTENCY_CONFLICT' })
  monitor.start()
  async function until<T>(load: () => Promise<T>, matches: (value: T) => boolean, timeout = 10000) {
    const stop = Date.now() + timeout
    do {
      const value = await load()
      if (matches(value)) return value
      await wait(100)
    } while (Date.now() < stop)
    throw new Error('Expected state did not arrive')
  }
  const observed = await until(() => snapshots(compute), (values) =>
    values.length >= 2 && values.filter((value) => [node.id, alternate.id].includes(value.node.id))
      .every((value) => value.inventory.running.state === 'reachable' && value.status.gpuState === 'available'))
  assert.equal(routeJob({ ...input, routing: 'AUTO' }, observed, []).selected?.node.id, alternate.id)
  assert.equal(routeJob({ ...input, routing: 'AUTO', model: { ...input.model, digest: 'another-digest' } }, observed, []).selected, null)
  const damaged = observed.map((entry) => ({ ...entry, status: { ...entry.status, gpuState: 'unavailable' as const } }))
  assert.equal(routeJob(input, damaged, []).reason, 'TELEMETRY_UNAVAILABLE')

  const renderModel = { nodeId: node.id, name: 'comfy-text-to-image-v1', digest: 'fixture-render' } as const
  const render: InferenceRequest = {
    kind: 'RENDER', contract: renderModel.name, model: renderModel, routing: 'MANUAL', contextTokens: 512,
    turnId: randomUUID(), prompt: 'Synthetischer Hocker', seed: 1, size: '512x512', steps: 12,
  }
  const withRender = observed.map(value => value.node.id !== node.id ? value : ({
    ...value, render: {
      nodeId: node.id, url: 'https://render.fixture.test', digest: renderModel.digest, verifiedExclusiveInstance: true as const,
      timeoutMs: 120000, template: { version: renderModel.name, sourceRevision: comfySourceRevision,
        providerVersion: '1.2.3', checkpoint: 'fixture.safetensors', checkpointSha256: 'a'.repeat(64), estimatedMiB: 1024 },
    },
  }))
  const fixtureClaim = { nodeId: node.id, reservedMiB: 1024, held: false, decision: 'RENDER_EXCLUSIVE' }
  assert.equal(routeJob(render, withRender, []).reason, 'RENDER_EXCLUSIVE')
  assert.equal(routeJob(render, withRender, [{ ...fixtureClaim, decision: 'MANUAL_NODE' }]).selected, null)
  assert.equal(routeJob(input, withRender, [fixtureClaim]).selected, null)
  assert.equal(routeJob(render, withRender, [{ ...fixtureClaim, held: true }]).reason, 'NODE_HELD')

  const second = await store.enqueue(owner.id, randomUUID(), input)
  const claims = await Promise.all([store.claim('worker-one', observed), store.claim('worker-two', observed)])
  const first = claims.find((entry) => entry)?.job
  assert.ok(first)
  assert.equal(claims.filter(Boolean).length, 1)
  assert.equal((await db.inferenceJob.findUniqueOrThrow({ where: { id: second.id } })).status, 'WAITING_RESOURCES')
  await store.cancel(second.id, owner.id, false)
  await db.inferenceJob.update({ where: { id: first.id }, data: { leaseUntil: new Date(0) } })
  await store.expire()
  const interrupted = await db.inferenceJob.findUniqueOrThrow({ where: { id: first.id } })
  assert.equal(interrupted.status, 'INTERRUPTED')
  assert.equal(interrupted.held, true)
  assert.equal(await store.heartbeat(first.id, first.worker!), false)
  assert.equal(await store.claim('worker-three', observed), null)
  await store.reconcile(node.id)

  function request(path: string, opt: { cookie?: string; method?: string; raw?: object; key?: string; source?: string } = {}) {
    const headers: Record<string, string> = {}
    if (opt.cookie) headers.Cookie = opt.cookie
    if (opt.key) headers['Idempotency-Key'] = opt.key
    if (opt.method) headers.Origin = opt.source ?? origin
    if (opt.raw) headers['Content-Type'] = 'application/json'
    return fetch(base + path, { method: opt.method, headers, body: opt.raw ? JSON.stringify(opt.raw) : undefined })
  }
  async function login(email: string) {
    const result = await request('/auth/login', { method: 'POST', raw: { email, password } })
    assert.equal(result.status, 200)
    return result.headers.get('Set-Cookie')!.split(';')[0]
  }
  const ownCookie = await login(owner.email)
  const foreignCookie = await login(stranger.email)
  const adminCookie = await login(admin.email)
  const freshJob = await store.enqueue(owner.id, randomUUID(), input)
  const path = `/inference/jobs/${freshJob.id}`
  assert.equal((await request(path)).status, 401)
  assert.equal((await request(path, { cookie: foreignCookie })).status, 404)
  assert.equal((await request(path, { cookie: adminCookie })).status, 200)
  assert.equal((await request(path + '/result', { cookie: adminCookie })).status, 404)
  assert.equal((await request(path + '/events', { cookie: adminCookie })).status, 404)
  assert.equal((await fetch(base + path + '/events', {
    headers: { Cookie: ownCookie, Origin: 'https://other.example.test' },
  })).status, 403)
  assert.equal((await request(path + '/cancel', { method: 'POST', cookie: ownCookie, source: 'https://other.example.test' })).status, 403)

  worker = createWorker(store, compute, provider, config)
  worker.start()
  const events = await request(path + '/events', { cookie: ownCookie })
  assert.equal(events.status, 200)
  const streamed = await events.text()
  assert.match(streamed, /event: delta/)
  assert.match(streamed, /event: final/)
  const finished = await (await request(path + '/result', { cookie: ownCookie })).json()
  assert.equal(finished.text, 'Visible answer')
  assert.equal(finished.job.usage.outputPerSecond, 8)
  assert.ok(finished.job.usage.ttftMs !== null)
  assert.ok(!JSON.stringify(await (await request(path, { cookie: adminCookie })).json()).includes('Visible answer'))

  const cancellation = await store.enqueue(owner.id, randomUUID(), input)
  await until(() => db.inferenceJob.findUniqueOrThrow({ where: { id: cancellation.id } }), (row) => row.text === 'Visible answer')
  await store.cancel(cancellation.id, owner.id, false)
  const cancelled = await until(() => db.inferenceJob.findUniqueOrThrow({ where: { id: cancellation.id } }), (row) => row.status === 'CANCELLED')
  assert.equal(cancelled.held, true)
  const blocked = await store.enqueue(owner.id, randomUUID(), input)
  await until(() => db.inferenceJob.findUniqueOrThrow({ where: { id: blocked.id } }), (row) => row.reason === 'NODE_HELD')
  await store.cancel(blocked.id, owner.id, false)

  const embedding = await store.enqueue(owner.id, randomUUID(), { kind: 'EMBED', model: input.model,
    routing: 'AUTO', contextTokens: 1024, input: ['Fixture'] })
  const vector = await until(() => db.inferenceJob.findUniqueOrThrow({ where: { id: embedding.id } }), (row) => row.status === 'SUCCEEDED')
  assert.equal(vector.nodeId, alternate.id)
  assert.deepEqual(vector.embeddings, [[1, 2]])
  assert.equal(started, 3)
  assert.equal((await request(path + '/result', { method: 'DELETE', cookie: ownCookie })).status, 204)
  assert.equal((await (await request(path + '/result', { cookie: ownCookie })).json()).text, null)

  await worker.stop()
  worker = undefined
  const priorPath = `/inference/jobs/${interrupted.id}/retry`
  const retryKey = randomUUID()
  const retry = await request(priorPath, { method: 'POST', cookie: ownCookie, key: retryKey })
  assert.equal(retry.status, 202)
  const retried = await retry.json()
  assert.equal(retried.retryOfId, interrupted.id)
  const duplicate = await request(priorPath, { method: 'POST', cookie: ownCookie, key: retryKey })
  assert.equal((await duplicate.json()).id, retried.id)
  for (let count = 0; count < 7; count++) await store.enqueue(owner.id, randomUUID(), input)
  await assert.rejects(store.enqueue(owner.id, randomUUID(), input), { code: 'INFERENCE_QUEUE_FULL' })

  await db.inferenceJob.update({ where: { id: retried.id }, data: { waitingUntil: new Date(0) } })
  await store.expire()
  const expired = await db.inferenceJob.findUniqueOrThrow({ where: { id: retried.id } })
  assert.equal(expired.reason, 'QUEUE_TIMEOUT')
})
