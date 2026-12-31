import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { setTimeout as wait } from 'node:timers/promises'
import { test } from 'node:test'
import type { InferenceRequest } from '@ai-harness/shared'
import { createHermes, readHermesEvents, type Hermes } from '../src/adapters/compute/hermes.js'
import { createTargetPolicy } from '../src/adapters/compute/policy.js'
import { createTargetClient, type TargetClient } from '../src/adapters/compute/transport.js'
import { createOllamaInference, readChat } from '../src/adapters/compute/inference.js'
import { createDatabase } from '../src/db/client.js'
import { startListeners } from '../src/http/listeners.js'
import { hashPassword } from '../src/modules/auth/password.js'
import { readAgentsConfig, delegation } from '../src/modules/agents/config.js'
import { approveTool } from '../src/modules/agents/gateway.js'
import { createAgentStore, runDetails, view } from '../src/modules/agents/store.js'
import { createAgentWorker, handshake } from '../src/modules/agents/worker.js'
import { readComputeConfig } from '../src/modules/compute/config.js'
import { createCompute } from '../src/modules/compute/index.js'
import { createJobStore, timeline } from '../src/modules/inference/store.js'
import { readInferenceConfig, parseInferenceRequest } from '../src/modules/inference/validation.js'
import { parseScheduledInference } from '../src/modules/inference/validation.js'
import { routeJob, type Snapshot } from '../src/modules/inference/routing.js'
import { tlsFixture, tlsRequest } from './fixtures/gateway-tls.js'

async function* bytes(...pieces: string[]) {
  for (const piece of pieces) yield Buffer.from(piece)
}

async function claimFromProcess(worker: string, snapshot: Snapshot) {
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { readFileSync } from 'node:fs'
    import { createDatabase } from './src/db/client.ts'
    import { createJobStore } from './src/modules/inference/store.ts'
    import { readInferenceConfig } from './src/modules/inference/validation.ts'
    const snapshot = JSON.parse(readFileSync(0, 'utf8'))
    snapshot.node.updatedAt = new Date(snapshot.node.updatedAt)
    const db = createDatabase(process.env.TEST_DATABASE_URL)
    try {
      const claim = await createJobStore(db, readInferenceConfig()).claim(process.argv[1], [snapshot])
      process.stdout.write(JSON.stringify(claim?.job.id ?? null))
    } finally {
      await db.$disconnect()
    }
  `, worker], { cwd: new URL('../', import.meta.url), stdio: ['pipe', 'pipe', 'ignore'] })
  child.stdin.end(JSON.stringify(snapshot))
  const closed = once(child, 'close')
  let output = ''
  for await (const chunk of child.stdout) output += chunk.toString()
  const [code] = await closed
  assert.equal(code, 0)
  return JSON.parse(output) as string | null
}

const host = '192.0.2.10'
const url = 'https://runtime.example.test:8443/hermes'
const profile = {
  url, pin: 'synthetic-pin', alias: 'agent-model', model: { nodeId: randomUUID(), name: 'local:fixture', digest: 'digest' },
  context: 65536, output: 256, tools: ['demo_draft'], toolCalls: 2,
}
const env = { AGENT_RUNTIME: JSON.stringify(profile), AGENT_GATEWAY_TOKEN: 'a'.repeat(64),
  AGENT_DELEGATION_KEY: 'b'.repeat(64), COMPUTE_SECRET_HERMES: 'synthetic-outbound' }
const rule = { service: 'hermes', url, addresses: [host], tokenEnv: 'COMPUTE_SECRET_HERMES' }
const policy = createTargetPolicy([rule], [], env)
const config = readAgentsConfig(policy, env)!
const signal = new AbortController().signal
const discovery = {
  models: ['hermes-agent'],
  capabilities: {
    auth: { type: 'bearer' as const, required: true as const }, runtime: { mode: 'server_agent' as const },
    features: { run_submission: true as const },
    harness_bridge: { contract: 'run-bound-v1' as const, pin: profile.pin, model_gateway_only: true as const,
      effective_tools: profile.tools, autonomous_jobs: false as const },
  },
  toolsets: [{ name: 'harness', enabled: true, tools: profile.tools }],
}
const succeeded = { status: 'completed', output: 'Endgültige Antwort', runtime: { model: null, provider: null } }

test('Hermes verifies the dedicated TLS rule, the pinned bridge, and the 202 replay/status contract', async () => {
  assert.throws(() => createTargetPolicy([{ ...rule, url: 'http://runtime.example.test' }], [], env))
  assert.throws(() => createTargetPolicy([{ ...rule, tokenEnv: undefined }], [], env))
  assert.throws(() => createTargetPolicy([rule], ['192.0.2.0/24'], env))
  let resolved = false
  const restricted = createTargetClient(policy, 2000, async () => { resolved = true; return [host] })
  assert.throws(() => restricted.hermes(url, 'status', signal, async () => '', { id: '../models' }), { state: 'blocked' })
  assert.equal(resolved, false)
  let calls = 0
  const mock: TargetClient['hermes'] = async (_url, operation, _signal, consume, options) => {
    const data = operation === 'models' ? { data: [{ id: 'hermes-agent' }] } :
      operation === 'capabilities' ? discovery.capabilities : operation === 'toolsets' ? { data: discovery.toolsets } :
      operation === 'submit' ? { run_id: 'run_test' } :
      { ...succeeded, run_id: 'run_test', usage: { input_tokens: 7, output_tokens: 3 }, runtime: { provider: '', model: '' } }
    if (operation === 'submit') assert.deepEqual(options?.submit, { input: 'Fixture', key: 'stable', delegation: 'c'.repeat(64) })
    return { status: operation === 'submit' ? 202 : 200,
      replayed: operation === 'submit' && ++calls > 1, value: await consume(bytes(JSON.stringify(data))) }
  }
  const adapter = createHermes({ hermes: mock }, url)
  assert.equal(await handshake(adapter, config, signal), true)
  assert.equal(await handshake({ ...adapter, discover: async () => ({ ...discovery,
    capabilities: { ...discovery.capabilities, harness_bridge: undefined } }) }, config, signal), false)
  const first = await adapter.submit('Fixture', 'stable', 'c'.repeat(64), signal)
  const replay = await adapter.submit('Fixture', 'stable', 'c'.repeat(64), signal)
  assert.equal(first.status, 202)
  assert.equal(replay.runId, first.runId)
  assert.equal(replay.replayed, true)
  assert.deepEqual((await adapter.status('run_test', signal))?.runtime, { provider: null, model: null })
})

test('Hermes validates SSE IDs, stream gaps and truncation without persisting reasoning', async () => {
  const values: import('../src/adapters/compute/hermes.js').HermesEvent[] = []
  const receive = async (value: typeof values[number]) => { values.push(value) }
  await readHermesEvents(bytes(
    ': open\r\n\r\nid: 1\r\ndata: {"run_id":"run_ok","seq":1,"event":"message.delta","delta":"Hi","reasoning_content":"private"}\r\n\r\n',
    'data: {"run_id":"run_ok","event":"replay.truncated","oldest_retained_seq":5}\n\n',
    'id: 5\ndata: {"run_id":"run_ok","seq":5,"event":"run.completed","output":"Hi"}\n\n',
    'id: 6\ndata: {"run_id":',
  ), 'run_ok', receive)
  assert.deepEqual(values, [
    { cursor: '1', seq: 1, event: 'message.delta', delta: 'Hi' },
    { cursor: null, seq: null, event: 'replay.truncated' },
    { cursor: '5', seq: 5, event: 'run.completed', delta: undefined },
  ])
  await assert.rejects(readHermesEvents(bytes('id: 2\ndata: {"run_id":"run_ok","seq":1,"event":"x"}\n\n'), 'run_ok', receive))
  await assert.rejects(readHermesEvents(bytes('id: 1\ndata: {"run_id":"other","seq":1,"event":"x"}\n\n'), 'run_ok', receive))
})

test('model tools are opt-in and checked against the registered schemas', async () => {
  const frame = '{"done":true,"message":{"thinking":"invisible","tool_calls":[{"function":{"name":"demo_draft","arguments":{"reference":"demo-a"}}}]},"eval_count":12}'
  await assert.rejects(readChat(bytes(frame), async () => {}))
  const result = await readChat(bytes(frame), async () => {}, { tools: ['demo_draft'], context: 65536, output: 100 })
  assert.equal(result.toolCalls?.[0]?.name, 'demo_draft')
  assert.equal(result.text, '')
  await assert.rejects(readChat(bytes(frame.replace('demo-a', 'unknown')), async () => {},
    { tools: ['demo_draft'], context: 65536, output: 100 }))
  assert.throws(() => parseInferenceRequest({ agent: true, contextTokens: 65536 }))
})

const testDatabase = process.env.TEST_DATABASE_URL
test('owned runs, recovery, cancellation, M2 callbacks and approval share durable state', {
  skip: !testDatabase, timeout: 24000,
}, async (t) => {
  assert.ok(testDatabase)
  const db = createDatabase(testDatabase)
  const secondDb = createDatabase(testDatabase)
  const password = 'Synthetic-password-fixture-73'
  const passwordHash = await hashPassword(password)
  const owner = await db.user.create({ data: { email: randomUUID() + '@example.test', passwordHash } })
  const stranger = await db.user.create({ data: { email: randomUUID() + '@example.test', passwordHash } })
  const directModel = { name: 'direct:fixture', digest: 'direct-digest' }
  const node = await db.computeNode.create({ data: { id: config.model.nodeId, name: 'Fixture Agent GPU',
    enabled: true, inferenceEnabled: true, inferenceUrl: 'https://ollama.example.test',
    ollamaUrl: 'http://192.0.2.11:11435', telemetryUrl: 'http://192.0.2.11:9836',
    inferenceResidency: { mode: 'BOUNDED_TTL', keepAliveSeconds: 10, modelSlots: 1 },
    inferenceModels: [
      { ...directModel, kinds: ['CHAT'], maxContext: 4096, memoryMiB: 6000, residentMiB: 256 },
      { name: config.model.name, digest: config.model.digest, kinds: ['CHAT'],
        maxContext: 65536, memoryMiB: 6000, residentMiB: 256, agent: true, agentTools: true },
    ],
  } })
  const store = createAgentStore(db, config, 1)
  await store.definition()
  await db.agentDefinition.update({ where: { id: 'hermes' }, data: { enabled: true, state: 'reachable',
    healthSignature: config.signature, checkedAt: new Date() } })
  const jobs = createJobStore(db, readInferenceConfig())
  const secondWorker = createJobStore(secondDb, readInferenceConfig())
  let submits = 0
  let complete = false
  const runtime: Hermes = {
    discover: async () => discovery,
    submit: async () => ({ status: 202, runId: 'run_' + (++submits), replayed: false }),
    status: async (id) => id === 'run_2' ? { status: 'unknown' } : complete ? succeeded : { status: 'running' },
    events: async (_run, _cursor, _signal, emit) => {
      await emit({ cursor: '1', seq: 1, event: 'message.delta', delta: 'Entwurf' })
      await emit({ cursor: '1', seq: 1, event: 'message.delta', delta: 'Entwurf' })
      await emit({ cursor: '3', seq: 3, event: 'message.delta', delta: 'Lücke' })
    },
    cancel: async () => true,
  }
  const worker = createAgentWorker(db, config, runtime, jobs, 1)
  const origin = 'http://harness.example.test'
  let listeners: Awaited<ReturnType<typeof startListeners>> | undefined
  t.after(async () => {
    await listeners?.close()
    await db.user.deleteMany({ where: { id: { in: [owner.id, stranger.id] } } })
    await db.computeNode.delete({ where: { id: node.id } })
    await db.$disconnect()
    await secondDb.$disconnect()
  })
  const tls = await tlsFixture(t)
  await tls.publish(await tls.issue())
  const reserved = createServer()
  await once(reserved.listen(0, '127.0.0.1'), 'listening')
  const gatewayPort = (reserved.address() as AddressInfo).port
  await new Promise<void>((resolve) => reserved.close(() => resolve()))
  const compute = createCompute(db, readComputeConfig({ ...env, COMPUTE_TARGETS: JSON.stringify([rule]) }))
  listeners = await startListeners({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: 0, APP_ORIGIN: origin,
    DATABASE_URL: testDatabase, SESSION_TTL_HOURS: 1 }, db, compute, {
    ...env, AGENT_GATEWAY_TLS_HOST: '127.0.0.1', AGENT_GATEWAY_TLS_PORT: String(gatewayPort),
    AGENT_GATEWAY_TLS_CERT_FILE: tls.certFile, AGENT_GATEWAY_TLS_KEY_FILE: tls.keyFile,
  })
  const peers = new Set<string | undefined>()
  assert.ok(listeners.gateway)
  listeners.gateway.on('request', (req) => peers.add(req.socket.remoteAddress))
  const base = 'http://127.0.0.1:' + (listeners.api.address() as AddressInfo).port + '/api'

  const key = randomUUID()
  const [a, replay] = await Promise.all([store.enqueue(owner.id, key, { text: 'Fixture prompt' }),
    store.enqueue(owner.id, key, { text: 'Fixture prompt' })])
  assert.equal(a.id, replay.id)
  await assert.rejects(store.enqueue(owner.id, key, { text: 'Changed' }), { code: 'IDEMPOTENCY_CONFLICT' })
  const b = await store.enqueue(stranger.id, randomUUID(), { text: 'Another prompt' })
  await worker.once()
  assert.equal(submits, 2)
  await worker.once()
  // An unrelated user cannot retrieve run content even when the UUID is known.
  assert.equal(await store.owned(a.id, stranger.id), null)
  const current = (await store.owned(a.id, owner.id))!
  const other = (await store.owned(b.id, stranger.id))!
  const first = current.status === 'RUNNING' ? current : other
  const bad = first.id === a.id ? other : current
  assert.equal(bad.status, 'INTERRUPTED')
  assert.equal(view(first, bad.session.ownerId).text, null)
  assert.equal(first.streamGap, true)
  assert.equal(submits, 2)
  const actor = first.session.ownerId
  assert.equal(await db.inferenceJob.count({ where: { ownerId: { in: [owner.id, stranger.id] } } }), 0)

  async function request(path: string, value: object, idem: string, proof = delegation(config, first.id, actor, first.deadline),
    parent = first.id, localAddress = '127.0.0.1', headers: Record<string, string> = {}) {
    const { response } = await tlsRequest(gatewayPort, '/api/agent-gateway' + path, tls.ca, {
      localAddress, method: 'POST', headers: { 'Content-Type': 'application/json',
      Authorization: 'Bearer ' + config.gatewayToken, 'X-Harness-Run': parent,
      'X-Harness-Delegation': proof, 'Idempotency-Key': idem, ...headers }, body: JSON.stringify(value),
    })
    return response
  }
  const modelInput = { model: config.alias, messages: [{ role: 'user', content: 'Fixture' }], max_tokens: 128,
    tools: [{ type: 'function', function: { name: 'demo_draft' } }] }
  const chat = '/v1/chat/completions'
  async function assertDenied(callback: Promise<Response>) {
    const response = await callback
    assert.equal(response.status, 403)
    assert.equal((await response.json()).error.code, 'AGENT_DELEGATION_DENIED')
  }
  const expired = new Date(Date.now() - 1000)
  await db.agentRun.update({ where: { id: first.id }, data: { deadline: expired } })
  await assertDenied(request(chat, modelInput, 'expired', delegation(config, first.id, actor, expired)))
  await db.agentRun.update({ where: { id: first.id }, data: { deadline: first.deadline } })
  await assertDenied(request(chat, modelInput, 'revoked', delegation(config, bad.id, bad.session.ownerId, bad.deadline), bad.id))
  await assertDenied(request(chat, modelInput, 'foreign', delegation(config, bad.id, bad.session.ownerId, bad.deadline)))
  await assertDenied(request(chat, modelInput, 'call-a', 'x'.repeat(64)))
  await assertDenied(request(chat, modelInput, 'no-proof', ''))
  await assertDenied(request(chat, modelInput, 'no-bearer', undefined, first.id, '127.0.0.1', { Authorization: '' }))
  await assertDenied(request(chat, modelInput, 'forged', undefined, first.id, '127.0.0.1', {
    Authorization: 'Bearer ' + 'c'.repeat(64), 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '192.0.2.41',
  }))
  await assertDenied(request(chat, modelInput, 'browser', undefined, first.id, '127.0.0.1', { Cookie: '' }))
  await assertDenied(request(chat, modelInput, 'browser', undefined, first.id, '127.0.0.1', { Origin: '' }))
  const viaPublic = await fetch(base + '/agent-gateway' + chat, { method: 'POST', headers: {
    'Content-Type': 'application/json', Authorization: 'Bearer ' + config.gatewayToken, 'X-Harness-Run': first.id,
    'X-Harness-Delegation': delegation(config, first.id, actor, first.deadline), 'Idempotency-Key': 'call-a',
    'X-Forwarded-Proto': 'https',
  }, body: JSON.stringify(modelInput) })
  assert.equal(viaPublic.status, 404)
  assert.equal(await db.agentStep.count({ where: { runId: { in: [first.id, bad.id] } } }), 0)
  assert.equal(await db.inferenceJob.count({ where: { ownerId: { in: [owner.id, stranger.id] } } }), 0)
  assert.equal((await request('/v1/chat/completions', { ...modelInput, keep_alive: -1 }, 'inject-residency')).status, 400)

  const reachable = { state: 'reachable', stale: false }
  const direct: InferenceRequest = { kind: 'CHAT', routing: 'MANUAL', model: { ...directModel, nodeId: node.id }, contextTokens: 1024,
    outputTokens: 64, messages: [{ role: 'user', content: 'Direct fixture' }] }
  let resident: { name: string; seconds: number; context: number } | null = null
  const wire: TargetClient['infer'] = async (_url, endpoint, payload, _signal, budget, consume, dispatched) => {
    assert.equal(endpoint, 'chat')
    assert.equal(budget.header, 60000)
    const body = payload as { model: string; keep_alive: number; options: { num_ctx: number } }
    assert.equal(body.keep_alive, 10)
    dispatched()
    resident = { name: body.model, context: body.options.num_ctx, seconds: body.keep_alive }
    const message = body.model === directModel.name ? { content: 'Direct answer' } : { tool_calls: [
      { function: { name: 'demo_draft', arguments: { reference: 'demo-a' } } },
    ] }
    return consume(bytes(JSON.stringify({ done: true, message, load_duration: 4000000 })))
  }
  const provider = createOllamaInference({ infer: wire }, readInferenceConfig())
  function snapshot(freeMiB = resident ? 1800 : 8192, observedAt = Date.now()) {
    return { node, inferenceAllowed: true, residencyVersion: '0.40.3',
      observation: { runningFrom: observedAt - 2, gpuFrom: observedAt },
      status: { backendVersion: '0.40.3', ollama: reachable, telemetry: reachable, gpuState: 'available',
        gpus: [{ state: 'available', stale: false, inconsistentFields: [], memoryFreeBytes: freeMiB * 2 ** 20,
          memoryTotalBytes: 8 * 2 ** 30, utilizationPercent: 0 }] },
      inventory: { catalog: reachable, running: { ...reachable, successfulAt: new Date(observedAt - 1).toISOString() },
        models: [directModel, config.model].map((model) => {
        const loaded = resident?.name === model.name
        return { ...model, installed: true, loadState: loaded ? 'loaded' : 'unloaded',
          ...(loaded && resident ? { residentDigest: model.digest, contextLength: resident.context, vramBytes: 6000 * 2 ** 20,
            expiresAt: new Date(observedAt + resident.seconds * 1000).toISOString() } : {}) }
      }) },
    } as unknown as Snapshot
  }
  async function runClaim(claim: NonNullable<Awaited<ReturnType<typeof jobs.claim>>>) {
    const output = await provider.execute(claim.url, claim.job.modelName, claim.input, signal,
      { delta: async () => {}, dispatched() {} }, { keepAliveSeconds: claim.keepAliveSeconds })
    await jobs.complete(claim.job.id, claim.job.worker!, { ...output, status: 'SUCCEEDED', reason: null, held: false })
    return output
  }
  const aFirst = await jobs.enqueue(actor, randomUUID(), direct)
  const cold = await jobs.claim('fixture-a', [snapshot()])
  assert.equal(cold?.job.id, aFirst.id)
  assert.equal(cold.job.reservedMiB, 6000)
  await runClaim(cold)
  await wait(5)
  const aAgain = await jobs.enqueue(actor, randomUUID(), direct)
  const warm = await jobs.claim('fixture-b', [snapshot()])
  assert.equal(warm?.job.id, aAgain.id)
  assert.equal(warm.job.reservedMiB, 256)
  assert.ok(timeline(warm.job).some((event) => event.reason === 'MODEL_READY'))
  await runClaim(warm)

  const result = request('/v1/chat/completions', modelInput, 'call-a')
  let child
  for (let attempt = 0; attempt < 30 && !child; attempt++) {
    child = await db.inferenceJob.findFirst({ where: { ownerId: actor, agentStep: { runId: first.id } } })
    if (!child) await wait(50)
  }
  assert.ok(child)
  assert.ok(child.runUntil && child.waitingUntil < child.runUntil && child.runUntil < first.deadline)
  const blocked = () => db.inferenceJob.findUniqueOrThrow({ where: { id: child.id } })
  const legacy = snapshot()
  legacy.node = { ...node, inferenceResidency: { mode: 'UNMANAGED' } }
  const reference: InferenceRequest = { ...direct, model: config.model }
  assert.equal(routeJob(reference, [legacy], []).reason, 'INSUFFICIENT_VRAM')
  const alternate = snapshot(8192)
  alternate.node = { ...legacy.node, id: randomUUID() }
  alternate.inventory.models.forEach((value) => { value.loadState = 'unloaded' })
  assert.equal(routeJob({ ...reference, routing: 'AUTO' }, [legacy, alternate], []).selected?.node.id, alternate.node.id)
  assert.equal(routeJob(reference, [legacy, alternate], []).selected, null)
  assert.equal(routeJob({ ...reference, routing: 'AUTO', model: { ...reference.model, digest: 'wrong' } }, [alternate], []).selected, null)
  assert.equal(routeJob({ ...reference, contextTokens: 65536 + 1 }, [alternate], []).selected, null)
  const automaticAgent = parseScheduledInference({ ...(child.request as object), routing: 'AUTO', allowedNodes: [alternate.node.id] })
  assert.equal(routeJob(automaticAgent, [legacy, alternate], []).selected?.node.id, alternate.node.id)
  assert.equal(routeJob(automaticAgent, [legacy], []).selected, null)

  assert.equal(await jobs.claim('fixture-a', [snapshot()]), null)
  assert.equal((await blocked()).reason, 'MODEL_SWITCH_NEEDED')
  await wait(1025)
  const hold = snapshot()
  assert.deepEqual(await Promise.all([jobs.claim('fixture-a', [hold]), claimFromProcess('fixture-b', hold)]), [null, null])
  const planned = await db.inferenceModelSwitch.findUniqueOrThrow({ where: { nodeId: node.id } })
  assert.equal(planned.jobId, child.id)
  assert.equal((await blocked()).reason, 'MODEL_SWITCH_REQUESTED')
  assert.equal((await blocked()).nodeId, null)

  const directJob = await jobs.enqueue(actor === owner.id ? stranger.id : owner.id, randomUUID(), direct)
  assert.equal(await secondWorker.claim('replacement-worker', [snapshot()]), null)
  assert.equal((await db.inferenceJob.findUniqueOrThrow({ where: { id: directJob.id } })).reason, 'MODEL_SWITCH_RESERVED')
  resident = null
  async function due(jobId: string) {
    await db.inferenceJob.update({ where: { id: jobId }, data: { nextCheckAt: new Date(0) } })
  }
  await due(child.id)
  assert.equal(await jobs.claim('fixture-a', [snapshot(8192, planned.requestedAt.getTime() - 1)]), null)
  assert.equal((await blocked()).reason, 'MODEL_AWAITING_TELEMETRY')
  await wait(5)
  const beforeRelease = snapshot()
  beforeRelease.observation!.gpuFrom = beforeRelease.observation!.runningFrom
  await due(child.id)
  assert.equal(await jobs.claim('fixture-a', [beforeRelease]), null)
  assert.equal((await blocked()).reason, 'MODEL_AWAITING_TELEMETRY')
  assert.ok((await db.inferenceModelSwitch.findUniqueOrThrow({ where: { nodeId: node.id } })).releaseObservedAt)
  await wait(5)
  await due(child.id)
  assert.equal(await jobs.claim('fixture-a', [snapshot(1800)]), null)
  assert.equal((await blocked()).reason, 'INSUFFICIENT_VRAM')
  await due(child.id)
  const observation = snapshot()
  const claims = await Promise.all([jobs.claim('fixture-a', [observation]), secondWorker.claim('fixture-b', [observation])])
  assert.equal(claims.filter(Boolean).length, 1)
  const claimed = claims.find((entry) => entry?.job.id === child.id)
  assert.ok(claimed)
  assert.deepEqual(timeline(claimed.job).slice(-4).map((event) => event.reason),
    ['MODEL_RELEASE_CONFIRMED', 'MANUAL_NODE', 'MODEL_LOAD_PENDING', null])
  assert.equal(claimed.job.reservedMiB, 6000)
  assert.equal(await db.inferenceModelSwitch.count({ where: { nodeId: node.id } }), 0)
  const answer = await runClaim(claimed)
  const callId = answer.toolCalls![0].id
  const response = await result
  assert.equal(response.status, 200)
  assert.equal((await response.json()).choices[0].finish_reason, 'tool_calls')
  const moved = await request(chat, modelInput, 'call-a', undefined, first.id, '127.0.0.2', {
    'X-Forwarded-Proto': 'http',
  })
  assert.equal(moved.status, 200)
  assert.equal((await moved.json()).choices[0].finish_reason, 'tool_calls')
  assert.deepEqual(peers, new Set(['127.0.0.1', '127.0.0.2']))
  assert.equal(await db.agentStep.count({ where: { runId: first.id, kind: 'MODEL' } }), 1)
  assert.equal(await db.inferenceJob.count({ where: { agentStep: { runId: first.id } } }), 1)
  const args = { reference: 'demo-a' }
  const pending = await request('/tools/demo_draft', args, callId)
  assert.equal(pending.status, 202)
  const approval = await pending.json()
  assert.equal((await request('/tools/demo_draft', { reference: 'demo-b' }, callId)).status, 409)
  await assert.rejects(approveTool(db, first.id, approval.stepId, bad.session.ownerId, true), { code: 'AGENT_NOT_FOUND' })
  await approveTool(db, first.id, approval.stepId, actor, true)
  assert.equal((await request('/tools/demo_draft', args, callId)).status, 200)
  assert.deepEqual(await (await request('/tools/demo_draft', args, callId)).json(),
    { reference: 'demo-a', status: 'entwurf', synthetic: true })
  assert.equal((await db.inferenceJob.findUniqueOrThrow({ where: { id: directJob.id } })).status, 'WAITING_RESOURCES')
  await wait(Math.max(0, directJob.createdAt.getTime() + 1010 - Date.now()))
  await due(directJob.id)
  assert.equal(await jobs.claim('fixture-a', [snapshot()]), null)
  assert.equal((await db.inferenceModelSwitch.findUniqueOrThrow({ where: { nodeId: node.id } })).jobId, directJob.id)
  resident = null
  await wait(5)
  await due(directJob.id)
  const back = await secondWorker.claim('fixture-b', [snapshot()])
  assert.equal(back?.job.id, directJob.id)
  await runClaim(back)
  complete = true
  await worker.once()
  const final = await db.agentRun.findUniqueOrThrow({ where: { id: first.id }, include: runDetails })
  assert.equal(final.status, 'SUCCEEDED')
  assert.equal(final.output, succeeded.output)
  assert.equal(view(final, bad.session.ownerId).steps[1].arguments, undefined)
  async function signIn(email: string) {
    const response = await fetch(base + '/auth/login', { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) })
    assert.equal(response.status, 200)
    return response.headers.get('Set-Cookie')!.split(';')[0]
  }
  const browser = base + '/agents/runs/' + final.id
  const authorized = await signIn(actor === owner.id ? owner.email : stranger.email)
  const unauthorized = await signIn(actor === owner.id ? stranger.email : owner.email)
  assert.equal((await fetch(browser, { headers: { Cookie: unauthorized } })).status, 404)
  assert.equal((await fetch(browser + '/events', { headers: { Cookie: unauthorized } })).status, 404)
  const stream = await fetch(browser + '/events', { headers: { Cookie: authorized } })
  assert.equal(stream.status, 200)
  assert.match(await stream.text(), /event: snapshot\n.*Endgültige Antwort/)
  const reconnect = await fetch(browser + '/events', { headers: { Cookie: authorized, 'Last-Event-ID': '0' } })
  assert.match(await reconnect.text(), /event: snapshot\n.*Endgültige Antwort/)

  complete = false
  const waiting = await store.enqueue(actor, randomUUID(), { text: 'Resource timeout fixture' })
  await worker.once()
  const timedOut = request('/v1/chat/completions', modelInput, 'call-timeout',
    delegation(config, waiting.id, actor, waiting.deadline), waiting.id)
  let blockedChild
  for (let attempt = 0; attempt < 30 && !blockedChild; attempt++) {
    blockedChild = await db.inferenceJob.findFirst({ where: { agentStep: { runId: waiting.id } } })
    if (!blockedChild) await wait(50)
  }
  assert.ok(blockedChild)
  const external = snapshot()
  external.inventory.models.find((value) => value.name === directModel.name)!.expiresAt = new Date(Date.now() + 300000).toISOString()
  assert.equal(await jobs.claim('fixture-a', [external]), null)
  assert.equal((await db.inferenceJob.findUniqueOrThrow({ where: { id: blockedChild.id } })).reason, 'MODEL_RESIDENCY_EXTERNAL')
  await db.inferenceJob.update({ where: { id: blockedChild.id }, data: { waitingUntil: new Date(0) } })
  const timeoutResponse = await timedOut
  assert.equal(timeoutResponse.status, 504)
  assert.equal((await timeoutResponse.json()).error.code, 'AGENT_MODEL_QUEUE_TIMEOUT')
  await worker.once()
  const failure = await store.owned(waiting.id, actor)
  assert.equal(failure?.status, 'FAILED')
  assert.equal(failure.reason, 'AGENT_MODEL_QUEUE_TIMEOUT')
  assert.equal(view(failure, actor).steps[0].reason, 'QUEUE_TIMEOUT')
  assert.equal(await db.inferenceModelSwitch.count({ where: { nodeId: node.id } }), 0)

  const cancelling = await store.enqueue(actor, randomUUID(), { text: 'Cancel model switch fixture' })
  await worker.once()
  const pendingCallback = request('/v1/chat/completions', modelInput, 'call-cancel',
    delegation(config, cancelling.id, actor, cancelling.deadline), cancelling.id)
  let cancelledChild
  for (let attempt = 0; attempt < 30 && !cancelledChild; attempt++) {
    cancelledChild = await db.inferenceJob.findFirst({ where: { agentStep: { runId: cancelling.id } } })
    if (!cancelledChild) await wait(50)
  }
  assert.ok(cancelledChild)
  await wait(1000)
  assert.equal(await jobs.claim('fixture-a', [snapshot()]), null)
  assert.equal((await db.inferenceModelSwitch.findUniqueOrThrow({ where: { nodeId: node.id } })).jobId, cancelledChild.id)
  assert.equal((await store.cancel(cancelling.id, actor, false)).status, 'CANCEL_REQUESTED')
  const exited = await db.inferenceJob.findUniqueOrThrow({ where: { id: cancelledChild.id } })
  assert.equal(exited.status, 'CANCELLED')
  assert.equal(exited.held, false)
  assert.equal(exited.nodeId, null)
  assert.equal(await db.inferenceModelSwitch.count({ where: { nodeId: node.id } }), 0)
  assert.ok([403, 409].includes((await pendingCallback).status))
  await worker.once()
  const neverDispatched = await store.enqueue(actor, randomUUID(), { text: 'Cancel fixture' })
  assert.equal((await store.cancel(neverDispatched.id, actor, false)).status, 'CANCELLED')
  const lost = await store.enqueue(actor, randomUUID(), { text: 'Lost dispatch fixture' })
  await db.agentRun.update({ where: { id: lost.id }, data: { dispatchAt: new Date(), status: 'RUNNING' } })
  await worker.once()
  assert.equal((await store.owned(lost.id, actor))?.status, 'INTERRUPTED')
  assert.equal(submits, 4)

  const draining = await store.enqueue(actor, randomUUID(), { text: 'Listener shutdown fixture' })
  await worker.once()
  const liveCallback = await request(chat, { ...modelInput, stream: true }, 'call-drain',
    delegation(config, draining.id, actor, draining.deadline), draining.id)
  assert.equal(liveCallback.status, 200)
  assert.match(liveCallback.headers.get('content-type')!, /^text\/event-stream/)
  const closing = listeners.close()
  assert.match(await liveCallback.text(), /agent_gateway_unavailable/)
  await closing
  const pendingJob = await db.inferenceJob.findFirstOrThrow({ where: { agentStep: { runId: draining.id } } })
  assert.ok(['QUEUED', 'WAITING_RESOURCES'].includes(pendingJob.status))
})
