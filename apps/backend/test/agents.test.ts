import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { setTimeout as wait } from 'node:timers/promises'
import { test } from 'node:test'
import express from 'express'
import type { InferenceRequest } from '@ai-harness/shared'
import { createHermes, readHermesEvents, type Hermes } from '../src/adapters/compute/hermes.js'
import { createTargetPolicy } from '../src/adapters/compute/policy.js'
import { createTargetClient, type TargetClient } from '../src/adapters/compute/transport.js'
import { readChat } from '../src/adapters/compute/inference.js'
import { createDatabase } from '../src/db/client.js'
import { createAuth } from '../src/modules/auth/router.js'
import { createAuthRepository } from '../src/modules/auth/repository.js'
import { hashPassword } from '../src/modules/auth/password.js'
import { handleError } from '../src/http/errors.js'
import { readAgentsConfig, delegation } from '../src/modules/agents/config.js'
import { approveTool, createAgentGateway } from '../src/modules/agents/gateway.js'
import { createAgentStore, runDetails, view } from '../src/modules/agents/store.js'
import { createAgentWorker, handshake } from '../src/modules/agents/worker.js'
import { createAgentsRouter } from '../src/modules/agents/router.js'
import { createJobStore } from '../src/modules/inference/store.js'
import { readInferenceConfig, parseInferenceRequest } from '../src/modules/inference/validation.js'
import type { Snapshot } from '../src/modules/inference/routing.js'

async function* bytes(...pieces: string[]) {
  for (const piece of pieces) yield Buffer.from(piece)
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
  const password = 'Synthetic-password-fixture-73'
  const passwordHash = await hashPassword(password)
  const owner = await db.user.create({ data: { email: randomUUID() + '@example.test', passwordHash } })
  const stranger = await db.user.create({ data: { email: randomUUID() + '@example.test', passwordHash } })
  const node = await db.computeNode.create({ data: { id: config.model.nodeId, name: 'Fixture Agent GPU',
    enabled: true, inferenceEnabled: true, inferenceUrl: 'https://ollama.example.test',
    ollamaUrl: 'http://192.0.2.11:11435', telemetryUrl: 'http://192.0.2.11:9836',
    inferenceModels: [{ name: config.model.name, digest: config.model.digest, kinds: ['CHAT'],
      maxContext: 65536, memoryMiB: 1024, agent: true, agentTools: true }],
  } })
  const store = createAgentStore(db, config, 1)
  await store.definition()
  await db.agentDefinition.update({ where: { id: 'hermes' }, data: { enabled: true, state: 'reachable',
    healthSignature: config.signature, checkedAt: new Date() } })
  const jobs = createJobStore(db, readInferenceConfig())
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
  const app = express()
  const origin = 'http://harness.example.test'
  const auth = createAuth({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: 5100, APP_ORIGIN: origin,
    DATABASE_URL: testDatabase, SESSION_TTL_HOURS: 1 }, createAuthRepository(db))
  app.use('/auth', auth.router)
  app.use('/agents', createAgentsRouter(db, auth, config, runtime, 1, origin, () => false))
  app.use('/gateway', createAgentGateway(db, config, false))
  app.use(handleError)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await db.user.deleteMany({ where: { id: { in: [owner.id, stranger.id] } } })
    await db.computeNode.delete({ where: { id: node.id } })
    await db.$disconnect()
  })
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/gateway'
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

  function request(path: string, value: object, idem: string, proof = delegation(config, first.id, actor, first.deadline)) {
    return fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json',
      Authorization: 'Bearer ' + config.gatewayToken, 'X-Harness-Run': first.id,
      'X-Harness-Delegation': proof, 'Idempotency-Key': idem }, body: JSON.stringify(value) })
  }
  const modelInput = { model: config.alias, messages: [{ role: 'user', content: 'Fixture' }], max_tokens: 128,
    tools: [{ type: 'function', function: { name: 'demo_draft' } }] }
  assert.equal((await request('/v1/chat/completions', modelInput, 'call-a', 'x'.repeat(64))).status, 403)

  const result = request('/v1/chat/completions', modelInput, 'call-a')
  let child
  for (let attempt = 0; attempt < 30 && !child; attempt++) {
    child = await db.inferenceJob.findFirst({ where: { ownerId: actor, agentStep: { runId: first.id } } })
    if (!child) await wait(50)
  }
  assert.ok(child)
  const direct: InferenceRequest = { kind: 'CHAT', routing: 'MANUAL', model: config.model, contextTokens: 1024,
    outputTokens: 64, messages: [{ role: 'user', content: 'Direct fixture' }] }
  const directJob = await jobs.enqueue(actor, randomUUID(), direct)
  const reachable = { state: 'reachable', stale: false }
  const snapshot = { node, inferenceAllowed: true,
    status: { ollama: reachable, telemetry: reachable, gpuState: 'available', gpus: [{ state: 'available', stale: false,
      inconsistentFields: [], memoryFreeBytes: 8 * 2 ** 30, memoryTotalBytes: 8 * 2 ** 30, utilizationPercent: 0 }] },
    inventory: { catalog: reachable, running: reachable, models: [{ ...config.model, installed: true, loadState: 'unloaded' }] },
  } as unknown as Snapshot
  const claims = await Promise.all([jobs.claim('fixture-a', [snapshot]), jobs.claim('fixture-b', [snapshot])])
  assert.equal(claims.filter(Boolean).length, 1)
  const claimed = claims.find((entry) => entry?.job.id === child.id)
  assert.ok(claimed)
  const callId = randomUUID()
  await jobs.complete(child.id, claimed.job.worker!, { status: 'SUCCEEDED', reason: null, held: false,
    toolCalls: [{ id: callId, name: 'demo_draft', arguments: { reference: 'demo-a' } }] })
  const response = await result
  assert.equal(response.status, 200)
  assert.equal((await response.json()).choices[0].finish_reason, 'tool_calls')
  assert.equal((await request('/v1/chat/completions', modelInput, 'call-a')).status, 200)
  assert.equal(await db.agentStep.count({ where: { runId: first.id, kind: 'MODEL' } }), 1)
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
  await jobs.cancel(directJob.id, actor, false)
  complete = true
  await worker.once()
  const final = await db.agentRun.findUniqueOrThrow({ where: { id: first.id }, include: runDetails })
  assert.equal(final.status, 'SUCCEEDED')
  assert.equal(final.output, succeeded.output)
  assert.equal(view(final, bad.session.ownerId).steps[1].arguments, undefined)
  async function signIn(email: string) {
    const response = await fetch(base.replace('/gateway', '/auth/login'), { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) })
    assert.equal(response.status, 200)
    return response.headers.get('Set-Cookie')!.split(';')[0]
  }
  const browser = base.replace('/gateway', '/agents/runs/') + final.id
  const authorized = await signIn(actor === owner.id ? owner.email : stranger.email)
  const unauthorized = await signIn(actor === owner.id ? stranger.email : owner.email)
  assert.equal((await fetch(browser, { headers: { Cookie: unauthorized } })).status, 404)
  assert.equal((await fetch(browser + '/events', { headers: { Cookie: unauthorized } })).status, 404)
  const stream = await fetch(browser + '/events', { headers: { Cookie: authorized } })
  assert.equal(stream.status, 200)
  assert.match(await stream.text(), /event: snapshot\n.*Endgültige Antwort/)
  const neverDispatched = await store.enqueue(actor, randomUUID(), { text: 'Cancel fixture' })
  assert.equal((await store.cancel(neverDispatched.id, actor, false)).status, 'CANCELLED')
  const lost = await store.enqueue(actor, randomUUID(), { text: 'Lost dispatch fixture' })
  await db.agentRun.update({ where: { id: lost.id }, data: { dispatchAt: new Date(), status: 'RUNNING' } })
  await worker.once()
  assert.equal((await store.owned(lost.id, actor))?.status, 'INTERRUPTED')
  assert.equal(submits, 2)
})
