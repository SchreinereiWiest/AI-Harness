import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import type { Artifact, AssistantOptions, AssistantProfile, Notice, ChatCapability, ChatTurn, ConversationSnapshot, Page, TaskCounts, TaskDetail, TaskSummary } from '@ai-harness/shared'
import { instructionsForRun } from '../src/modules/assistant/profiles.js'
import { createApp } from '../src/app.js'
import { createDatabase } from '../src/db/client.js'
import { readAgentsConfig } from '../src/modules/agents/config.js'
import { hashPassword } from '../src/modules/auth/password.js'
import { readComputeConfig } from '../src/modules/compute/config.js'
import { createCompute } from '../src/modules/compute/index.js'
import { createComputeMonitor } from '../src/modules/compute/monitor.js'

const databaseUrl = process.env.TEST_DATABASE_URL
const origin = 'http://workspace.example.test'

test('workspace APIs persist independent chats and expose only scoped task trees and streams', { skip: !databaseUrl, timeout: 25000 }, async (t) => {
  const db = createDatabase(databaseUrl!)
  const password = 'Synthetic-workspace-fixture-73'
  const passwordHash = await hashPassword(password)
  const accounts = await Promise.all(['USER', 'USER', 'ADMIN'].map((role) => db.user.create({ data: {
    email: `${randomUUID()}@example.test`, passwordHash, role: role as 'USER' | 'ADMIN',
  } })))
  const [owner] = accounts
  const profileId = 'test-' + randomUUID()
  const url = 'https://workspace-compute.example.test/inference'
  const agentUrl = 'https://workspace-agent.example.test'
  const policy = readComputeConfig({ COMPUTE_TARGETS: JSON.stringify([
    { service: 'inference', url, addresses: ['192.0.2.39'], tokenEnv: 'COMPUTE_SECRET_TEST' },
    { service: 'hermes', url: agentUrl, addresses: ['192.0.2.39'], tokenEnv: 'COMPUTE_SECRET_TEST' },
    { service: 'ollama', url: 'http://192.0.2.39:11434', addresses: ['192.0.2.39'] },
  ]), COMPUTE_SECRET_TEST: 'workspace-fixture-test-token' })
  const model = { name: 'workspace-fixture', digest: 'workspace-digest', family: null, quantization: null, capabilities: null }
  const node = await db.computeNode.create({ data: { name: 'Synthetic workspace node', inferenceEnabled: true, inferenceUrl: url,
    ollamaUrl: 'http://192.0.2.39:11434', telemetryUrl: null,
    inferenceModels: [{ name: model.name, digest: model.digest, kinds: ['CHAT'], maxContext: 16384, maxOutput: 8192, memoryMiB: 512, agent: true }],
  } })
  process.env.AGENT_RUNTIME = JSON.stringify({ url: agentUrl, pin: 'workspace-fixture', alias: 'fixture-local',
    model: { name: model.name, digest: model.digest, nodeId: node.id }, context: 4096, output: 256, profilePrompts: true })
  process.env.AGENT_GATEWAY_TOKEN = 'a'.repeat(64)
  process.env.AGENT_DELEGATION_KEY = 'b'.repeat(64)
  const agent = readAgentsConfig(createCompute(db, policy).policy)!
  await db.agentDefinition.upsert({ where: { id: 'hermes' },
    update: { enabled: true, state: 'reachable', healthSignature: agent.signature },
    create: { id: 'hermes', name: 'Fixture Agent', enabled: true, state: 'reachable', healthSignature: agent.signature } })
  const compute = createCompute(db, policy)
  const monitor = createComputeMonitor(() => compute.registry.list(), {
    version: async () => 'synthetic', catalog: async () => [{ ...model, diskBytes: 100 }], running: async () => [],
  }, async () => [], policy)
  monitor.start()
  const server = createApp({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: 5100, DATABASE_URL: databaseUrl!,
    SESSION_TTL_HOURS: 1, APP_ORIGIN: origin }, db, () => false, { ...compute, monitor }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`
  t.after(async () => {
    await monitor.stop()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await db.assistantProfile.deleteMany({ where: { id: profileId } })
    await db.user.deleteMany({ where: { id: { in: accounts.map((value) => value.id) } } })
    await db.computeNode.delete({ where: { id: node.id } })
    await db.$disconnect()
  })
  function call(path: string, method = 'GET', cookie?: string, body?: unknown, key?: string, signal?: AbortSignal) {
    return fetch(base + path, { method, signal, headers: { Origin: origin, ...(cookie ? { Cookie: cookie } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(key ? { 'Idempotency-Key': key } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) })
  }
  async function response<T>(request: Promise<Response>, status = 200) {
    const result = await request
    assert.equal(result.status, status, result.ok ? undefined : await result.clone().text())
    return result.json() as Promise<T>
  }
  const [ownCookie, otherCookie, adminCookie] = await Promise.all(accounts.map(async ({ email }) => {
    const login = await call('/auth/login', 'POST', undefined, { email, password })
    assert.equal(login.status, 200)
    return login.headers.get('Set-Cookie')!.split(';')[0]
  }))
  for (const route of ['/compute/nodes', `/compute/nodes/${node.id}/gpus`, '/models', '/inference/options', '/inference/overview', '/tasks?scope=global', '/tasks/events?scope=global']) {
    assert.equal((await call(route, 'GET', ownCookie)).status, 403, route)
  }
  assert.equal((await call('/conversations')).status, 401)
  for (let attempt = 0; attempt < 40; attempt++) {
    if ((await response<ChatCapability[]>(call('/conversations/capabilities', 'GET', ownCookie)))[0].available) break
    await wait(50)
  }

  const first = randomUUID()
  const second = randomUUID()
  for (const id of [first, second]) await response(call('/conversations', 'POST', ownCookie, { id, mode: 'DIRECT' }), 201)
  const key = randomUUID()
  const [one, replay, two] = await Promise.all([
    response<ChatTurn>(call(`/conversations/${first}/turns`, 'POST', ownCookie, { text: 'Synthetische Chatfrage' }, key), 202),
    response<ChatTurn>(call(`/conversations/${first}/turns`, 'POST', ownCookie, { text: 'Synthetische Chatfrage' }, key), 202),
    response<ChatTurn>(call(`/conversations/${second}/turns`, 'POST', ownCookie, { text: 'Unabhängiger Chat' }, randomUUID()), 202),
  ])
  assert.equal(one.task.id, replay.task.id)
  assert.notEqual(one.task.id, two.task.id)
  assert.equal((await call(`/conversations/${first}/turns`, 'POST', ownCookie, { text: 'Geänderte Frage' }, key)).status, 409)
  assert.equal((await call(`/conversations/${first}/turns`, 'POST', ownCookie, { text: 'Gleichzeitig im selben Chat' }, randomUUID())).status, 409)
  assert.equal((await call(`/conversations/${first}`, 'DELETE', ownCookie)).status, 409)
  assert.equal((await call(`/conversations/${first}`, 'GET', otherCookie)).status, 404)
  assert.equal((await call(`/conversations/${first}`, 'GET', adminCookie)).status, 404)
  assert.equal((await call(`/conversations/${first}/events`, 'GET', otherCookie)).status, 404)
  assert.equal((await call(`/conversations/${first}/turns/${one.id}/cancel`, 'POST', otherCookie)).status, 404)

  const controller = new AbortController()
  const stream = await call(`/conversations/${first}/events`, 'GET', ownCookie, undefined, undefined, controller.signal)
  assert.equal(stream.status, 200)
  const reader = stream.body!.getReader()
  const firstEvent = new TextDecoder().decode((await reader.read()).value)
  assert.match(firstEvent, /event: snapshot/)
  assert.match(firstEvent, new RegExp(one.task.id))
  await db.inferenceJob.update({ where: { id: one.task.id }, data: { status: 'SUCCEEDED', text: 'Synthetische Antwort', revision: 1,
    usage: { finishReason: 'length' }, finishedAt: new Date(), payloadUntil: new Date(Date.now() + 3600000) } })
  const finalEvent = new TextDecoder().decode((await reader.read()).value)
  assert.match(finalEvent, /Synthetische Antwort/)
  assert.match(finalEvent, /"finishReason":"length"/)
  controller.abort()
  const state = await response<ConversationSnapshot>(call(`/conversations/${first}`, 'GET', ownCookie))
  assert.equal(state.recent.items[0].answer, 'Synthetische Antwort')
  const alternative = await response<ChatTurn>(call(`/conversations/${first}/turns`, 'POST', ownCookie,
    { action: 'regenerate', turnId: one.id }, randomUUID()), 202)
  assert.equal(alternative.originId, one.id)
  assert.equal((await call(`/conversations/${first}/turns/${alternative.id}/cancel`, 'POST', ownCookie)).status, 204)

  const agentChat = randomUUID()
  await response(call('/conversations', 'POST', ownCookie, { id: agentChat, mode: 'AGENT' }), 201)
  const agentTurn = await response<ChatTurn>(call(`/conversations/${agentChat}/turns`, 'POST', ownCookie,
    { text: 'Synthetische Agent-Frage' }, randomUUID()), 202)
  assert.equal(agentTurn.task.type, 'run')
  const run = await db.agentRun.update({ where: { id: agentTurn.task.id }, data: { status: 'WAITING_FOR_APPROVAL',
    output: 'Privater synthetischer Entwurf' } })
  const child = await db.inferenceJob.create({ data: { ownerId: owner.id, idempotencyKey: randomUUID(), fingerprint: 'fixture',
    kind: 'CHAT', routing: 'MANUAL', interactive: true, requestedNodeId: node.id, modelName: model.name,
    waitingUntil: new Date(Date.now() + 30000) } })
  await db.agentStep.create({ data: { runId: run.id, key: 'fixture', kind: 'MODEL', name: 'fixture', version: 1, fingerprint: 'fixture',
    state: 'QUEUED', jobId: child.id } })
  const listing = await response<Page<TaskSummary>>(call('/tasks?scope=own', 'GET', ownCookie))
  assert.equal(listing.items.length, 4)
  assert.ok(listing.items.some((item) => item.id === run.id && item.stage === 'approval'))
  assert.ok(listing.items.every((item) => item.id !== child.id && item.node === null))
  const counts = await response<TaskCounts>(call('/tasks/counts', 'GET', ownCookie))
  assert.deepEqual(counts, { waiting: 1, approval: 1, active: 0, done: 1, failed: 0, stopped: 1 })
  const path = `/tasks/details?ids=run:${run.id},job:${child.id},job:${one.task.id}`
  const inspected = await response<TaskDetail[]>(call(path, 'GET', ownCookie))
  assert.equal(inspected.length, 3)
  const inspectedRun = inspected.find((row) => row.type === 'run')
  assert.equal(inspectedRun?.run.steps[0].jobId, child.id)
  assert.deepEqual(await response<TaskDetail[]>(call(path, 'GET', otherCookie)), [])
  assert.equal((await call('/tasks/details?ids=job:' + '-'.repeat(36), 'GET', ownCookie)).status, 400)
  const global = await response<TaskDetail[]>(call(path + '&scope=global', 'GET', adminCookie))
  assert.equal(global.length, 3)
  assert.equal(global.find((item) => item.type === 'run')?.run.text, null)
  assert.ok(global.every((item) => item.conversationId === null))

  const draftId = randomUUID()
  const draftInput = { id: draftId, title: 'Küchenprojekt', content: { kind: 'DRAFT', text: 'Synthetische Projektbeschreibung' } }
  assert.equal((await call('/results/' + one.id, 'GET', otherCookie)).status, 404)
  assert.equal((await call('/results/' + one.id, 'GET', adminCookie)).status, 404)
  const original = await response<Artifact>(call('/results/' + one.id, 'GET', ownCookie))
  assert.equal(original.original, true)
  assert.equal((await response<Artifact>(call('/results/turns/' + one.id, 'POST', ownCookie, draftInput), 201)).id, draftId)
  assert.equal((await response<Artifact>(call('/results/turns/' + one.id, 'POST', ownCookie, draftInput), 201)).version, 1)
  assert.equal((await call('/results/turns/' + one.id, 'POST', ownCookie,
    { ...draftInput, id: randomUUID(), content: { kind: 'TABLE', columns: ['A', 'B'], rows: [['nur eine Spalte']] } })).status, 400)
  const revision = { version: 1, content: { kind: 'DRAFT', text: 'Überarbeiteter synthetischer Entwurf' } }
  assert.equal((await call('/results/' + draftId, 'PUT', otherCookie, revision)).status, 404)
  assert.equal((await response<Artifact>(call('/results/' + draftId, 'PUT', ownCookie, revision))).version, 2)
  assert.equal((await call('/results/' + draftId, 'PUT', ownCookie, revision)).status, 409)
  assert.deepEqual((await response<Artifact>(call('/results/' + draftId + '?version=1', 'GET', ownCookie))).content, draftInput.content)
  const structured = await response<Artifact>(call('/results/turns/' + one.id, 'POST', ownCookie, {
    id: randomUUID(), title: 'Maße', content: { kind: 'TABLE', columns: ['Teil', 'Breite'], rows: [['Arbeitsplatte', '126 cm']] },
  }), 201)
  assert.equal(structured.content.kind, 'TABLE')

  const approvalStep = await db.agentStep.create({ data: {
    runId: run.id, key: 'synthetic-draft', kind: 'TOOL', name: 'demo_draft', version: 1,
    fingerprint: 'fixture', state: 'PENDING', arguments: { reference: 'demo-a' },
    approval: { create: { state: 'PENDING', fingerprint: 'fixture', expiresAt: new Date(Date.now() + 30000) } },
  } })
  const notifications = await response<Notice[]>(call('/notifications', 'GET', ownCookie))
  assert.ok(notifications.some((notice) => notice.id === 'job:' + one.task.id && notice.kind === 'COMPLETED' && !notice.read))
  assert.ok(notifications.some((notice) => notice.id === 'approval:' + approvalStep.id && notice.kind === 'APPROVAL'))
  assert.deepEqual(await response<Notice[]>(call('/notifications', 'GET', otherCookie)), [])
  assert.deepEqual(await response<Notice[]>(call('/notifications', 'GET', adminCookie)), [])
  assert.equal((await call('/notifications/read', 'POST', otherCookie, { keys: notifications.map((item) => item.id) })).status, 204)
  assert.equal(await db.notificationRead.count({ where: { ownerId: accounts[1].id } }), 0)
  assert.equal((await call('/notifications/read', 'POST', ownCookie, { keys: notifications.map((item) => item.id) })).status, 204)
  const secondLogin = await call('/auth/login', 'POST', undefined, { email: owner.email, password })
  const device = secondLogin.headers.get('Set-Cookie')!.split(';')[0]
  assert.ok((await response<Notice[]>(call('/notifications', 'GET', device))).every((notice) => notice.read))

  const profile = { version: 0, name: 'Küchenplanung', description: 'Synthetisches Testprofil',
    modes: ['DIRECT', 'ANALYSIS'], models: [], enabled: true, systemPrompt: 'Markiere synthetische Maße als Annahmen.',
    defaultOutput: 4096, maxOutput: 8192,
  }
  assert.equal((await call('/profiles/' + profileId, 'PUT', ownCookie, profile)).status, 403)
  const savedProfile = await response<AssistantProfile>(call('/profiles/' + profileId, 'PUT', adminCookie, profile))
  assert.equal(savedProfile.version, 1)
  const options = await response<AssistantOptions>(call('/conversations/options', 'GET', ownCookie))
  assert.equal(options.profiles.find((item) => item.id === profileId)?.systemPrompt, undefined)
  assert.ok(options.models.every(({ model }) => model.digest === null))
  const analysisChat = randomUUID()
  const voiceId = randomUUID()
  await response(call('/conversations', 'POST', ownCookie, { id: analysisChat, mode: 'DIRECT' }), 201)
  assert.equal((await call('/voice/conversations/' + analysisChat + '/stt/' + voiceId, 'POST', otherCookie, {})).status, 404)
  assert.equal((await call('/conversations/' + analysisChat + '/turns', 'POST', ownCookie, {
    text: 'Vergleiche die Küchenvarianten.', mode: 'AUTO', profileId, outputTokens: 4096, voiceId,
  }, randomUUID())).status, 404)
  await db.voiceTurn.create({ data: { id: voiceId, conversationId: analysisChat, sttMs: 125 } })
  const voiceRequest = { text: 'Vergleiche die Küchenvarianten.', mode: 'AUTO', profileId, outputTokens: 4096, voiceId }
  const voiceKey = randomUUID()
  const analysis = await response<ChatTurn>(call('/conversations/' + analysisChat + '/turns', 'POST', ownCookie, voiceRequest, voiceKey), 202)
  const duplicate = await response<ChatTurn>(call('/conversations/' + analysisChat + '/turns', 'POST', device, voiceRequest, voiceKey), 202)
  assert.equal(analysis.id, duplicate.id)
  assert.equal(analysis.voiceId, voiceId)
  assert.equal(analysis.resolution?.mode, 'ANALYSIS')
  assert.equal(analysis.resolution.output, 4096)
  assert.equal(analysis.resolution.profileVersion, 1)
  const applied = await db.inferenceJob.findUniqueOrThrow({ where: { id: analysis.task.id } })
  assert.equal((applied.request as { messages: { content: string; role: string }[] }).messages[0].role, 'system')
  assert.equal((applied.request as { messages: { content: string }[] }).messages[0].content, profile.systemPrompt)
  const newer = await response<AssistantProfile>(call('/profiles/' + profileId, 'PUT', adminCookie, {
    ...profile, version: 1, systemPrompt: 'Neue synthetische Instruktion.',
  }))
  assert.equal(newer.version, 2)
  assert.equal((await response<ConversationSnapshot>(call('/conversations/' + analysisChat, 'GET', ownCookie))).recent.items[0].resolution?.profileVersion, 1)
  assert.equal((await call('/profiles/' + profileId + '/revisions', 'GET', ownCookie)).status, 403)
  const usage = { outputTokens: 4096, finishReason: 'length' }
  const longText = 'Synthetischer Abschnitt der Küchenplanung. '.repeat(1300)
  await db.inferenceJob.update({ where: { id: analysis.task.id }, data: { status: 'SUCCEEDED', text: longText,
    usage, finishedAt: new Date(), payloadUntil: new Date(Date.now() + 3600000), revision: 1 } })
  assert.equal((await response<ConversationSnapshot>(call('/conversations/' + analysisChat, 'GET', ownCookie))).recent.items[0].answer, longText)
  const continued = await response<ChatTurn>(call('/conversations/' + analysisChat + '/turns', 'POST', ownCookie, {
    action: 'continue', turnId: analysis.id, mode: 'ANALYSIS', profileId, outputTokens: 4096,
  }, randomUUID()), 202)
  assert.equal(continued.resolution?.profileVersion, 2)
  assert.equal((await call('/conversations/' + analysisChat + '/turns/' + continued.id + '/cancel', 'POST', ownCookie)).status, 204)

  const referenceChat = randomUUID()
  await response(call('/conversations', 'POST', ownCookie, { id: referenceChat, mode: 'DIRECT' }), 201)
  const referenced = await response<ChatTurn>(call('/conversations/' + referenceChat + '/turns', 'POST', ownCookie, {
    text: 'Nutze den Entwurf.', mode: 'DIRECT', resultId: draftId, resultVersion: 1,
  }, randomUUID()), 202)
  assert.equal(referenced.resolution?.resultVersion, 1)
  assert.equal((await call('/conversations/' + referenceChat + '/turns/' + referenced.id + '/cancel', 'POST', ownCookie)).status, 204)
  const newAgentChat = randomUUID()
  await response(call('/conversations', 'POST', ownCookie, { id: newAgentChat, mode: 'DIRECT' }), 201)
  await response<AssistantProfile>(call('/profiles/' + profileId, 'PUT', adminCookie, {
    ...profile, version: 2, modes: ['DIRECT', 'AGENT'], systemPrompt: 'Gepinnter synthetischer Profilprompt.',
  }))
  const automaticAgent = await response<ChatTurn>(call('/conversations/' + newAgentChat + '/turns', 'POST', ownCookie, {
    text: 'Plane diese synthetische Aufgabe schritt für schritt.', mode: 'AUTO', profileId,
  }, randomUUID()), 202)
  assert.equal(automaticAgent.task.type, 'run')
  assert.equal(await instructionsForRun(db, automaticAgent.task.id), 'Gepinnter synthetischer Profilprompt.')
  const storedAgent = await db.agentRun.findUniqueOrThrow({ where: { id: automaticAgent.task.id } })
  assert.doesNotMatch(storedAgent.payload ?? '', /Gepinnter synthetischer Profilprompt/)

  const archived = await response<{ archivedAt: string }>(call(`/conversations/${first}`, 'PATCH', ownCookie, { title: 'Synthetischer Verlauf', archived: true }))
  assert.ok(archived.archivedAt)
  const history = await response<Page<{ id: string }>>(call('/conversations?archived=true&q=Verlauf', 'GET', ownCookie))
  assert.deepEqual(history.items.map((value) => value.id), [first])
  await response(call(`/conversations/${first}`, 'PATCH', ownCookie, { archived: false }))
  const fork = randomUUID()
  await response(call('/conversations', 'POST', ownCookie, { id: fork, mode: 'DIRECT', forkedFromId: first }), 201)
  assert.equal((await response<ConversationSnapshot>(call(`/conversations/${fork}`, 'GET', ownCookie))).recent.items.length, 0)
  assert.equal((await call(`/conversations/${first}`, 'DELETE', ownCookie)).status, 204)
  assert.equal((await call(`/conversations/${first}`, 'GET', ownCookie)).status, 404)
  assert.equal((await call('/results/' + draftId, 'GET', ownCookie)).status, 404)
  assert.equal(await db.resultArtifact.count({ where: { id: draftId } }), 0)
  assert.equal((await db.inferenceJob.findUniqueOrThrow({ where: { id: one.task.id } })).text, null)
  await db.inferenceJob.createMany({ data: Array.from({ length: 28 }, (_, index) => ({
    ownerId: owner.id, idempotencyKey: randomUUID(), fingerprint: 'fixture', kind: 'EMBED' as const,
    routing: 'MANUAL' as const, interactive: false, requestedNodeId: node.id, modelName: model.name,
    status: 'WAITING_RESOURCES' as const, waitingUntil: new Date(Date.now() + 30000), createdAt: new Date(Date.now() - index),
  })) })
  const firstPage = await response<Page<TaskSummary>>(call('/tasks?type=embedding&stage=waiting&sort=recent', 'GET', ownCookie))
  assert.equal(firstPage.items.length, 25)
  assert.ok(firstPage.nextCursor)
  const secondPage = await response<Page<TaskSummary>>(call(`/tasks?type=embedding&stage=waiting&sort=recent&cursor=${firstPage.nextCursor}`, 'GET', ownCookie))
  assert.equal(secondPage.items.length, 3)
  assert.ok(secondPage.items.every(({ id }) => !firstPage.items.some((item) => item.id === id)))
  const listStream = new AbortController()
  const feed = await call('/tasks/events?stage=approval', 'GET', ownCookie, undefined, undefined, listStream.signal)
  assert.equal(feed.status, 200)
  assert.match(new TextDecoder().decode((await feed.body!.getReader().read()).value), new RegExp(run.id))
  listStream.abort()
})
