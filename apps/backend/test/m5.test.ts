import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, randomUUID, verify, X509Certificate } from 'node:crypto'
import { createServer as createTlsServer } from 'node:https'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { buildRender, comfySourceRevision, createComfyProvider } from '../src/adapters/compute/comfy.js'
import { createOllamaInference } from '../src/adapters/compute/inference.js'
import type { TargetClient } from '../src/adapters/compute/transport.js'
import { createAgentGatewayApp } from '../src/app.js'
import { createTargetPolicy } from '../src/adapters/compute/policy.js'
import { createGatewayTlsServer } from '../src/http/gateway-tls.js'
import { delegation, readAgentsConfig } from '../src/modules/agents/config.js'
import { createAgentStore } from '../src/modules/agents/store.js'
import { tlsFixture, tlsRequest } from './fixtures/gateway-tls.js'
import { ApiError } from '../src/http/errors.js'
import { createDatabase } from '../src/db/client.js'
import { createFileStore } from '../src/modules/assistant/files.js'
import { checkedPng } from '../src/modules/assistant/png.js'
import { domainIntent } from '../src/modules/assistant/profiles.js'
import { cpDelegation, createConnectors } from '../src/modules/integrations/connectors.js'
import type { AppDeployment, AppGrant, AppTarget } from '../src/modules/integrations/deployment.js'
import { endpoint } from '../src/modules/integrations/deployment.js'
import { authorizeOperation, effectiveBindings, localDataPolicy, mayReadAppRun } from '../src/modules/integrations/policy.js'
import { createAppComputeApi } from '../src/modules/integrations/compute-service.js'
import { createAppTransport } from '../src/modules/integrations/transport.js'
import { readInferenceConfig } from '../src/modules/inference/validation.js'
import { embedInSharedSpace, type MultimodalDeployment } from '../src/modules/inference/multimodal.js'

function digest(data: string | Buffer) { return createHash('sha256').update(data).digest('hex') }
const target: AppTarget = { id: 'cp-test', type: 'CP', url: 'https://carpenters.fixture.svc.cluster.local',
  network: 'SERVICE_DNS', tokenEnv: 'APP_SECRET_FIXTURE', timeoutMs: 300, requestsPerMinute: 60, allowLive: false,
  cp: { issuer: 'fixture-harness', audience: 'fixture-cp', keyEnv: 'APP_SECRET_SIGNER', tenant: randomUUID(),
    service: randomUUID(), token: randomUUID(), serviceGrantVersion: 2, tokenGrantVersion: 3 } }
const grant: AppGrant = { ownerId: randomUUID(), integrationId: randomUUID(), subject: 'verified-synthetic-subject',
  tenant: target.cp!.tenant, scopes: ['integration.daily_briefing'], resources: [], mock: false }

function png(width = 1, height = 1) {
  function chunk(name: string, value: Buffer) {
    const data = Buffer.concat([Buffer.from(name), value])
    const length = Buffer.alloc(4)
    length.writeUInt32BE(value.length)
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(data))
    return Buffer.concat([length, data, crc])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header), chunk('tEXt', Buffer.from('metadata\0synthetic')),
    chunk('IDAT', deflateSync(Buffer.alloc(height * (width * 3 + 1)))), chunk('IEND', Buffer.alloc(0))])
}

test('M5 routing, local-only data classes and CP signatures reject unbound inputs', async () => {
  assert.equal(domainIntent('Welche To-dos stehen heute im Geschäft an?'), 'firma')
  assert.equal(domainIntent('Welche Designreferenzen hast du?'), 'design')
  assert.equal(domainIntent('Wie ist der PV-Ertrag?'), 'home')
  assert.equal(domainIntent('Wie ist der Stand im Depot?'), 'trading')
  assert.equal(domainIntent('Erkläre eine Schleife'), undefined)
  assert.throws(() => domainIntent('Firma und Wetter zusammen'), /one application/)
  assert.equal(localDataPolicy('PERSONAL').handling, 'LOCAL_ONLY')
  for (const value of ['SECRET', 'UNKNOWN', 'other']) assert.throws(() => localDataPolicy(value))

  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const env = { APP_SECRET_SIGNER: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() }
  const body = '{"date":"2026-01-03"}'
  const run = randomUUID()
  const step = randomUUID()
  const [header, claims, signature] = cpDelegation(target, grant, 'integration.daily_briefing', run, step, body, env).split('.')
  const values = JSON.parse(Buffer.from(claims!, 'base64url').toString())
  assert.equal(values.bodyHash, digest(body))
  assert.equal(values.token, target.cp!.token)
  assert.equal(values.run, run)
  assert.equal(values.step, step)
  assert.equal(values.sub, grant.subject)
  assert.equal(values.exp - values.iat, 30)
  assert.ok(verify(null, Buffer.from(header + '.' + claims), publicKey, Buffer.from(signature!, 'base64url')))
  assert.throws(() => cpDelegation(target, { ...grant, tenant: randomUUID() }, 'integration.daily_briefing', run, step, body, env))

  assert.throws(() => endpoint({ ...target, url: 'http://carpenters.fixture.svc' }))
  assert.throws(() => endpoint({ ...target, url: 'https://kubernetes.default.svc' }))
  assert.throws(() => endpoint({ ...target, url: 'https://carpenters.fixture.svc/%2e%2e' }))
  const transport = createAppTransport({ APP_SECRET_FIXTURE: 'fixture-token' },
    (async () => [{ address: '127.0.0.1', family: 4 }]) as never)
  await assert.rejects(transport.cp(target, 'integration.capabilities.read', AbortSignal.timeout(100)), { code: 'APP_TARGET_BLOCKED' })
})

test('verified CP wire projects exact fields and unknown handling is denied', async () => {
  const projectId = randomUUID()
  const { privateKey } = generateKeyPairSync('ed25519')
  process.env.APP_SECRET_SIGNER = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const scope = 'projects.read'
  let handling = 'LOCAL_ONLY'
  const connector = createConnectors({
    cp: async (_target, operation, _signal, body, signed) => {
      assert.equal(operation, scope)
      assert.deepEqual(JSON.parse(body!), { id: projectId })
      assert.ok(signed)
      return { dataPolicy: { classification: 'CONFIDENTIAL', source: scope, handling },
        project: { id: projectId, title: 'Synthetisches Projekt', status: 'active', version: '2026-01-03T08:00:00Z',
          description: 'omit this field' } }
    },
    home: async () => { throw new Error('unexpected') },
    homeLight: async () => { throw new Error('unexpected') },
    homeForecast: async () => { throw new Error('unexpected') },
  })
  const operation = { run: randomUUID(), step: randomUUID() }
  try {
    const response = await connector.invoke('cp_project_status', { id: projectId }, grant, operation, AbortSignal.timeout(1000), target)
    assert.deepEqual(response, { synthetic: false, project: { id: projectId, label: 'Synthetisches Projekt', status: 'active', path: `/Projects/${projectId}` },
      retrievedAt: response.retrievedAt, revision: '2026-01-03T08:00:00Z' })
    handling = 'EXTERNAL'
    await assert.rejects(connector.invoke('cp_project_status', { id: projectId }, grant, operation, AbortSignal.timeout(1000), target),
      { code: 'APP_CONTRACT_MISMATCH' })
  } finally { delete process.env.APP_SECRET_SIGNER }
})

test('CP mutation receipts bind the named draft and require an independent CP approver', async () => {
  const { privateKey } = generateKeyPairSync('ed25519')
  process.env.APP_SECRET_SIGNER = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const origin = { run: randomUUID(), step: randomUUID() }
  const author = randomUUID()
  const draftId = randomUUID()
  const objectId = randomUUID()
  const fingerprint = digest('cp-fixture')
  const cpGrant = { ...grant, externalActorId: author, scopes: ['projects.create', 'integration.mutation.execute'] }
  let approver = author
  let writes = 0
  const connector = createConnectors({
    cp: async (_target, operation, _signal, body) => {
      if (operation === 'integration.mutation.execute') {
        writes++
        assert.deepEqual(JSON.parse(body!), { id: draftId, fingerprint })
      }
      return {
        dataPolicy: { classification: 'CONFIDENTIAL', source: operation, handling: 'LOCAL_ONLY' },
        draft: { id: draftId, fingerprint, operation: 'projects.create', runId: origin.run, prepareStepId: origin.step,
          expiresAt: new Date(Date.now() + 120000).toISOString(),
          decidedById: approver, status: operation.endsWith('.execute') ? 'succeeded' : 'approved',
          ...(operation.endsWith('.execute') ? { result: { id: objectId } } : {}) },
      }
    },
    home: async () => { throw new Error('unexpected') },
    homeLight: async () => { throw new Error('unexpected') },
    homeForecast: async () => { throw new Error('unexpected') },
  })
  const input = { draftId, operation: 'projects.create', fingerprint }
  const signal = AbortSignal.timeout(1000)
  try {
    await assert.rejects(connector.invoke('cp_project_commit', input, cpGrant, origin, signal, target, true),
      { code: 'APP_CP_APPROVAL_REQUIRED' })
    assert.equal(writes, 0)
    approver = randomUUID()
    await assert.rejects(connector.invoke('cp_project_commit', { ...input, fingerprint: digest('different') },
      cpGrant, origin, signal, target, true), { code: 'APP_CONTRACT_MISMATCH' })
    assert.equal(writes, 0)
    const result = await connector.invoke('cp_project_commit', input, cpGrant, origin, signal, target, true)
    assert.equal(writes, 1)
    assert.ok('objectId' in result)
    assert.equal(result.objectId, objectId)
  } finally { delete process.env.APP_SECRET_SIGNER }
})

test('home write checks the exact observed state and reconciles a timeout without resending', async () => {
  const entity = 'light.fixture'
  const observedAt = '2026-01-03T08:00:00Z'
  const inbound = { entity, observedAt, observed: 'off', desired: 'on' }
  const home: AppTarget = { id: 'home-test', type: 'HOME', url: 'https://home.fixture', network: 'FIXED_ADDRESS',
    addresses: ['10.0.0.2'], tokenEnv: 'APP_SECRET_FIXTURE', allowDeviceActions: true, allowForecast: true,
    timeoutMs: 300, requestsPerMinute: 60, allowLive: false }
  let state = 'off'
  let timestamp = observedAt
  let writes = 0
  const connector = createConnectors({
    cp: async () => { throw new Error('unexpected') },
    home: async (_target, _signal, name) => ({ entity_id: name, state, last_updated: timestamp,
      attributes: { temperature_unit: '°C' } }),
    homeLight: async (_target, _signal, name, desired) => {
      assert.equal(name, entity)
      writes++
      state = desired
      timestamp = '2026-01-03T08:00:30Z'
      throw new ApiError(504, 'APP_TIMEOUT', 'synthetic fixture timeout')
    },
    homeForecast: async (_target, _signal, name) => ({ service_response: { [name]: {
      forecast: [
        { datetime: new Date(Date.now() + 1800000).toISOString(), condition: 'cloudy', temperature: 16 },
        { datetime: new Date(Date.now() + 7200000).toISOString(), condition: 'sunny', temperature: 21 },
      ],
    } } }),
  })
  const signal = AbortSignal.timeout(1000)
  const origin = { run: randomUUID(), step: randomUUID() }
  await assert.rejects(connector.invoke('home_light_set', { ...inbound, observedAt: timestamp.replace(':00Z', ':01Z') },
    grant, origin, signal, home, true), { code: 'APP_CONFLICT' })
  assert.equal(writes, 0)
  const value = await connector.invoke('home_light_set', inbound, grant, origin, signal, home, true)
  assert.ok('value' in value)
  assert.equal(value.value, 'on')
  assert.equal(writes, 1)
  const forecast = await connector.invoke('home_forecast', { entity: 'weather.fixture', hours: 1 }, grant, origin, signal, home)
  assert.ok('forecast' in forecast)
  assert.equal(forecast.forecast.length, 1)
  assert.equal(forecast.forecast[0]?.temperature, 16)
})

test('mock connectors expose typed scoped operations and simulate approvals', async () => {
  const connector = createConnectors()
  const run = randomUUID()
  const step = randomUUID()
  const projectId = randomUUID()
  const signal = AbortSignal.timeout(1000)
  const home = await connector.invoke('home_state', { entity: 'sensor.synthetic_energy' }, grant, { run, step }, signal)
  assert.ok('value' in home)
  assert.equal(home.synthetic, true)
  assert.equal(home.value, 42)
  assert.equal(home.unit, 'W')
  const read = await connector.invoke('design_search', { projectId, tag: 'holz' }, grant, { run, step }, signal)
  assert.ok('items' in read)
  assert.equal(read.items.length, 1)
  const input = { projectId, artifactId: randomUUID(), revision: 1, tags: ['holz'] }
  const before = await connector.invoke('design_import_review', input, grant, { run, step }, signal)
  const after = await connector.invoke('design_import_review', input, grant, { run, step }, signal, undefined, true)
  assert.ok('state' in before && 'state' in after)
  assert.equal(before.state, 'denied')
  assert.equal(after.state, 'simulated')
})

test('bounded PNG derivatives strip metadata and reject corrupt data', () => {
  const raw = png()
  const result = checkedPng(raw)
  assert.equal(result.width, 1)
  assert.equal(result.height, 1)
  assert.ok(result.bytes.length < raw.length)
  assert.ok(!result.bytes.includes(Buffer.from('synthetic')))
  assert.throws(() => checkedPng(Buffer.concat([raw, Buffer.alloc(1)])))
  assert.throws(() => checkedPng(png(2049, 1)))
})

test('Vision sends a local structured request with scoped image bytes', async () => {
  let payload: Record<string, unknown> | undefined
  let local = false
  let reads = 0
  const fixture = { done: true, done_reason: 'stop', message: { content: JSON.stringify({
    observations: [{ category: 'furniture', label: 'Tisch', confidence: 'low', evidence: 'Synthetische Platte' }],
  }) } }
  const provider = createOllamaInference({ async infer(_url, _op, body, _signal, _budget, consume, dispatched, localOnly) {
    payload = body
    local = Boolean(localOnly)
    dispatched()
    return consume([Buffer.from(JSON.stringify(fixture))] as unknown as AsyncIterable<Buffer>)
  } }, readInferenceConfig({}), async () => { reads++; return png() })
  const result = await provider.execute('https://inference.fixture.test', 'fixture-vision', {
    kind: 'VISION', routing: 'MANUAL', model: { name: 'fixture-vision', digest: 'sha256:fixture', nodeId: randomUUID() },
    contract: 'ollama-vision-v1', outputTokens: 256, contextTokens: 2048,
    image: { id: randomUUID(), revision: 1, sha256: digest(png()) },
  }, AbortSignal.timeout(1000), { delta: async () => {}, dispatched() {} }, { ownerId: randomUUID() })
  assert.equal(reads, 2)
  assert.equal(local, true)
  assert.equal(payload?.stream, false)
  assert.match(result.text!, /Synthetische Platte/)

})

test('image and text embeddings share an exact versioned space and finite unit vectors', async () => {
  const deployment: MultimodalDeployment = {
    nodeId: randomUUID(), url: 'https://multimodal.fixture.test', model: 'synthetic', verifiedLocalModel: true,
    contract: { version: 1, modelDigest: 'sha256:' + digest('model'), space: 'fixture-space',
      preprocessing: 'fixture-transform', dimensions: 2 },
    estimatedMiB: 1024, timeoutMs: 20000,
  }
  let vector = [1, 0]
  const client: Pick<TargetClient, 'multimodal'> = {
    async multimodal(_url, data, _signal, consume, dispatched) {
      dispatched()
      const { modality } = data as { modality: string }
      const result = JSON.stringify({ ...deployment.contract, modality, vector })
      return consume([Buffer.from(result)] as unknown as AsyncIterable<Buffer>)
    },
  }
  const image = await embedInSharedSpace(client, deployment, { modality: 'image', image: png() }, AbortSignal.timeout(1000), () => {})
  const text = await embedInSharedSpace(client, deployment, { modality: 'text', text: 'Synthetische Eingabe' }, AbortSignal.timeout(1000), () => {})
  assert.equal(JSON.parse(image.text).space, JSON.parse(text.text).space)
  assert.deepEqual(image.embeddings, text.embeddings)
  vector = [0.1, 0.2]
  await assert.rejects(embedInSharedSpace(client, deployment, { modality: 'text', text: 'Fixture' },
    AbortSignal.timeout(1000), () => {}))
  vector = [1]
  await assert.rejects(embedInSharedSpace(client, deployment, { modality: 'image', image: png() },
    AbortSignal.timeout(1000), () => {}))
})

test('pinned Comfy workflow uses bounded parameters and a stable job ID', async () => {
  const id = randomUUID()
  const template = { version: 'comfy-text-to-image-v1', sourceRevision: comfySourceRevision, providerVersion: '1.2.3',
    checkpoint: 'fixture.safetensors', checkpointSha256: digest('fixture'), estimatedMiB: 4096 } as const
  const args = { prompt: 'synthetic wooden stool', seed: 1, size: '512x512', steps: 12 }
  const { body } = buildRender(template, id, args)
  assert.equal(body.prompt_id, id)
  assert.throws(() => buildRender(template, id, { ...args, graph: { class_type: 'unexpected' } }))
  assert.throws(() => buildRender(template, id, { ...args, steps: 500 }))
  let historyId = id
  const provider = createComfyProvider({
    async comfy(_url, operation, _signal, consume) {
      const fixtures = {
        health: { system: { comfyui_version: '1.2.3' } }, submit: { prompt_id: id, number: 1 },
        history: { [historyId]: { status: { status_str: 'success', completed: true }, outputs: { '7': { images: [{
          filename: 'harness_' + id.replaceAll('-', '') + '_00001_.png', subfolder: '', type: 'output',
        }] } } } },
      }
      const bytes = operation.name === 'image' ? png(512, 512) : Buffer.from(JSON.stringify(fixtures[operation.name]))
      return { status: 200, replayed: false, value: await consume([bytes] as unknown as AsyncIterable<Buffer>) }
    },
  } satisfies Pick<TargetClient, 'comfy'>, 'https://fixture.test', template)
  const signal = AbortSignal.timeout(2000)
  const receipt = await provider.submit(id, args, signal)
  assert.equal((await provider.artifact(receipt, signal)).provenance.id, id)
  historyId = randomUUID()
  await assert.rejects(provider.status(receipt, signal))
})

test('application and image grants isolate two users and reflect revocation', { skip: !process.env.TEST_DATABASE_URL }, async t => {
  const db = createDatabase(process.env.TEST_DATABASE_URL!)
  const root = await mkdtemp(join(tmpdir(), 'harness-m5-images-'))
  process.env.APP_ARTIFACT_ROOT = root
  const users = [randomUUID(), randomUUID()]
  const integrationId = randomUUID()
  const nodeId = randomUUID()
  try {
    const [ownerId, otherId] = users as [string, string]
    const resource = randomUUID()
    await db.user.createMany({ data: users.map(id => ({ id, email: id + '@example.test', passwordHash: 'synthetic-placeholder' })) })
    await db.appIntegration.create({ data: { id: integrationId, type: 'CP', name: 'Fixture CP', targetRef: 'synthetic',
      mode: 'MOCK', enabled: true, status: 'MOCK_READY', scopes: ['projects.read'] } })
    const deployment: AppDeployment = { targets: [], grants: [{
      ...grant, integrationId, ownerId, scopes: ['projects.read'], resources: [resource], mock: true,
    }] }
    const allowed = await effectiveBindings(db, ownerId, 'firma', deployment)
    assert.ok(allowed.cp_project_status)
    assert.deepEqual(await effectiveBindings(db, otherId, 'firma', deployment), {})
    assert.deepEqual(await effectiveBindings(db, ownerId, 'home', deployment), {})
    await authorizeOperation(db, ownerId, allowed, 'cp_project_status', { id: resource }, deployment)
    await assert.rejects(authorizeOperation(db, ownerId, allowed, 'cp_project_status', { id: randomUUID() }, deployment))
    await db.appIntegration.update({ where: { id: integrationId }, data: { enabled: false, version: { increment: 1 } } })
    await assert.rejects(authorizeOperation(db, ownerId, allowed, 'cp_project_status', { id: resource }, deployment))
    assert.equal(await mayReadAppRun(db, ownerId, allowed), false)

    const conversation = await db.conversation.create({ data: { ownerId, title: 'Fixture', mode: 'DIRECT' } })
    const job = await db.inferenceJob.create({ data: {
      ownerId, idempotencyKey: randomUUID(), fingerprint: digest('text-fixture'), kind: 'CHAT',
      routing: 'MANUAL', interactive: true, status: 'SUCCEEDED', requestedNodeId: randomUUID(),
      modelName: 'fixture', waitingUntil: new Date(), text: 'Synthetische Antwort',
      payloadUntil: new Date(Date.now() + 60_000),
    } })
    const turn = await db.conversationTurn.create({ data: { conversationId: conversation.id, sequence: 1, jobId: job.id,
      requestKey: randomUUID(), fingerprint: digest('fixture') } })
    const id = randomUUID()
    const files = createFileStore(db)
    const raw = png()
    await files.stage(ownerId, turn.id, id, 'Fixture PNG', digest(raw), raw)
    await files.stage(ownerId, turn.id, id, 'Fixture PNG', digest(raw), raw)
    const stored = await files.read(id, ownerId)
    assert.equal(digest(stored), digest(checkedPng(raw).bytes))
    await assert.rejects(files.read(id, otherId), { status: 404 })
    await assert.rejects(files.read(id, ownerId, 1, digest('wrong')), { status: 404 })
    const tls = await tlsFixture(t)
    const serverCert = await tls.issue()
    const clientCert = await tls.issue(2, 'clientAuth')
    const foreignCert = await tls.issue(2, 'clientAuth')
    const token = randomBytes(32).toString('base64url')
    const model = { nodeId, name: 'fixture-vision', digest: 'fixture-vision-digest' }
    await db.computeNode.create({ data: {
      id: nodeId, name: 'Fixture Vision Node', ollamaUrl: 'https://fixture.example.test',
      inferenceUrl: 'https://fixture-inference.example.test',
      inferenceEnabled: true, inferenceModels: [{ name: model.name, digest: model.digest, kinds: ['VISION'],
        maxContext: 4096, memoryMiB: 4096, vision: 'ollama-vision-v1' }],
    } })
    const clientConfig = {
      id: 'synthetic-suite', version: 1, tokenSha256: digest(token),
      certificateSha256: digest(new X509Certificate(clientCert.leaf).raw), enabled: true,
      ownerId, subject: 'verified-fixture', tenant: randomUUID(), project: randomUUID(),
      model, contextTokens: 4096, outputTokens: 512, images: [{ id, sha256: digest(stored) }],
      uploads: [{ id: randomUUID(), turnId: turn.id, sourceHash: digest(raw), imageHash: digest(stored), bytes: raw.length }],
    }
    const server = createTlsServer({ cert: serverCert.cert, key: serverCert.key, ca: tls.ca,
      requestCert: true, rejectUnauthorized: true }, createAppComputeApi(db, async () => [clientConfig], () => false))
    await once(server.listen(0, '127.0.0.1'), 'listening')
    const port = (server.address() as AddressInfo).port
    const input = {
      contract: 'ollama-vision-v1', purpose: 'design-library-tagging', tenant: clientConfig.tenant, project: clientConfig.project,
      subject: clientConfig.subject, item: randomUUID(), image: { id, revision: 1, sha256: digest(stored) },
    }
    const submit = async (fixture: typeof clientCert, payload: object) => (await tlsRequest(port, '/api/app-compute/v1/jobs', tls.ca, {
      method: 'POST', cert: fixture.cert, key: fixture.key, body: JSON.stringify(payload),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    })).response
    try {
      assert.equal((await submit(foreignCert, input)).status, 403)
      assert.equal((await submit(clientCert, { ...input, project: randomUUID() })).status, 403)
      const upload = clientConfig.uploads[0]!
      const uploadAsset = async (fixture: typeof clientCert, hash: string) => (await tlsRequest(port, '/api/app-compute/v1/assets/' + upload.id, tls.ca, {
        method: 'PUT', cert: fixture.cert, key: fixture.key, body: raw,
        headers: { 'Content-Type': 'image/png', 'X-Content-Sha256': hash, Authorization: 'Bearer ' + token },
      })).response
      assert.equal((await uploadAsset(foreignCert, upload.sourceHash)).status, 403)
      assert.equal((await uploadAsset(clientCert, digest('wrong source'))).status, 400)
      const staged = await uploadAsset(clientCert, upload.sourceHash)
      assert.equal(staged.status, 201)
      assert.equal((await staged.json()).sha256, upload.imageHash)
      assert.equal((await submit(clientCert, { ...input, item: randomUUID(), image: { id: upload.id, revision: 1, sha256: upload.imageHash } })).status, 202)
      const accepted = await submit(clientCert, input)
      assert.equal(accepted.status, 202)
      const reply = await accepted.json()
      const replay = await submit(clientCert, input)
      assert.equal(replay.status, 202)
      assert.equal((await replay.json()).id, reply.id)
      await files.purge(id, ownerId)
      await assert.rejects(files.read(id, ownerId), { status: 404 })
      const revoked = await tlsRequest(port, '/api/app-compute/v1/jobs/' + reply.id, tls.ca, {
        cert: clientCert.cert, key: clientCert.key, headers: { Authorization: 'Bearer ' + token },
      })
      assert.equal(revoked.response.status, 404)
    } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
  } finally {
    await db.appIntegration.deleteMany({ where: { id: integrationId } })
    await db.user.deleteMany({ where: { id: { in: users } } })
    await db.computeNode.deleteMany({ where: { id: nodeId } })
    await db.$disconnect()
    delete process.env.APP_ARTIFACT_ROOT
    await rm(root, { force: true, recursive: true })
  }
})

test('application tool callbacks require the run manifest, previous model arguments and current grant', {
  skip: !process.env.TEST_DATABASE_URL, timeout: 15000,
}, async t => {
  const db = createDatabase(process.env.TEST_DATABASE_URL!)
  const directory = await mkdtemp(join(tmpdir(), 'harness-m5-grants-'))
  process.env.APP_INTEGRATIONS_FILE = join(directory, 'fixture.json')
  const ownerId = randomUUID()
  const integrationId = randomUUID()
  const projectId = randomUUID()
  const url = 'https://fixture-agent.example.test'
  const env = {
    COMPUTE_SECRET_HERMES: 'outbound-fixture',
    AGENT_GATEWAY_TOKEN: digest('gateway-fixture'), AGENT_DELEGATION_KEY: digest('delegation-fixture'),
    AGENT_RUNTIME: JSON.stringify({ url, pin: 'm5-fixture', alias: 'fixture', output: 256, context: 4096,
      model: { nodeId: randomUUID(), name: 'fixture', digest: 'fixture-digest' },
      tools: ['cp_project_status', 'home_state', 'design_search'], toolCalls: 2 }),
  }
  const policy = createTargetPolicy([{ service: 'hermes', url, addresses: ['192.0.2.10'], tokenEnv: 'COMPUTE_SECRET_HERMES' }], [], env)
  const config = readAgentsConfig(policy, env)!
  const store = createAgentStore(db, config, 1)
  t.after(async () => {
    await db.user.deleteMany({ where: { id: ownerId } })
    await db.appIntegration.deleteMany({ where: { id: integrationId } })
    await db.$disconnect()
    delete process.env.APP_INTEGRATIONS_FILE
    await rm(directory, { force: true, recursive: true })
  })

  await db.user.create({ data: { id: ownerId, email: ownerId + '@example.test', passwordHash: 'synthetic' } })
  await store.definition()
  await db.agentDefinition.update({ where: { id: 'hermes' }, data: { enabled: true, state: 'reachable',
    healthSignature: config.signature } })
  await db.appIntegration.create({ data: { id: integrationId, type: 'CP', name: 'Synthetic CP', targetRef: 'synthetic',
    mode: 'MOCK', enabled: true, status: 'MOCK_READY', scopes: ['projects.read'] } })
  const deployment = { targets: [], grants: [{ ...grant, integrationId, ownerId, scopes: ['projects.read'],
    resources: [projectId], mock: true }] }
  await writeFile(process.env.APP_INTEGRATIONS_FILE!, JSON.stringify(deployment), { mode: 0o600 })
  const bindings = await effectiveBindings(db, ownerId, 'firma')
  const initial = await store.enqueue(ownerId, randomUUID(), { text: 'Synthetische Projektfrage', bindings })
  await db.agentRun.update({ where: { id: initial.id }, data: { status: 'RUNNING', dispatchAt: new Date() } })
  const job = await db.inferenceJob.create({ data: { ownerId, idempotencyKey: randomUUID(),
    kind: 'CHAT', routing: 'MANUAL', interactive: true, status: 'SUCCEEDED',
    fingerprint: digest('model-fixture'), requestedNodeId: config.model.nodeId,
    modelName: config.model.name, waitingUntil: new Date(),
    toolCalls: [{ id: 'offered-project', name: 'cp_project_status', arguments: { id: projectId } }] } })
  await db.agentStep.create({ data: { runId: initial.id, key: 'model:fixture', kind: 'MODEL', name: 'fixture',
    version: 1, fingerprint: digest('model-fixture'), state: 'SUCCEEDED', jobId: job.id } })
  const tls = await tlsFixture(t)
  await tls.publish(await tls.issue())
  const listener = await createGatewayTlsServer({ certFile: tls.certFile, keyFile: tls.keyFile, host: '127.0.0.1', port: 0 },
    createAgentGatewayApp(db, config, () => true, () => false))
  await once(listener.server.listen(0, '127.0.0.1'), 'listening')
  t.after(() => {
    listener.stopReload()
    return new Promise<void>(resolve => listener.server.close(() => resolve()))
  })
  const port = (listener.server.address() as AddressInfo).port
  const proof = delegation(config, initial.id, ownerId, initial.deadline)
  async function call(name: string, key: string, body: object) {
    return (await tlsRequest(port, '/api/agent-gateway/tools/' + name, tls.ca, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.gatewayToken,
        'X-Harness-Run': initial.id, 'X-Harness-Delegation': proof, 'Idempotency-Key': key },
      body: JSON.stringify(body),
    })).response
  }

  assert.equal((await call('home_state', 'offered-project', { entity: 'sensor.fixture' })).status, 403)
  assert.equal((await call('cp_project_status', 'forged', { id: projectId })).status, 403)
  assert.equal((await call('cp_project_status', 'offered-project', { id: randomUUID() })).status, 403)
  const result = await call('cp_project_status', 'offered-project', { id: projectId })
  assert.equal(result.status, 200)
  const output = await result.json()
  assert.equal(output.synthetic, true)
  assert.equal(output.project.id, projectId)
  assert.deepEqual(await (await call('cp_project_status', 'offered-project', { id: projectId })).json(), output)
  assert.equal(await db.agentStep.count({ where: { runId: initial.id, kind: 'TOOL' } }), 1)
  await writeFile(process.env.APP_INTEGRATIONS_FILE!, JSON.stringify({ ...deployment, grants: [] }))
  assert.equal((await call('cp_project_status', 'offered-project', { id: projectId })).status, 403)
})
