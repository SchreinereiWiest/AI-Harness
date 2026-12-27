import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { networkInterfaces } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import type { ComputeNodeStatus, NodeConfiguration, NodeModels } from '@ai-harness/shared'
import { createNvidiaAdapter, parseNvidiaMetrics } from '../src/adapters/compute/nvidia.js'
import { createOllamaAdapter } from '../src/adapters/compute/ollama.js'
import { createTargetPolicy } from '../src/adapters/compute/policy.js'
import { createTargetClient } from '../src/adapters/compute/transport.js'
import { createApp } from '../src/app.js'
import { createDatabase } from '../src/db/client.js'
import { hashPassword } from '../src/modules/auth/password.js'
import { readComputeConfig } from '../src/modules/compute/config.js'
import { createCompute } from '../src/modules/compute/index.js'
import { mergeGpuSamples } from '../src/modules/compute/observations.js'

const mockIp = Object.values(networkInterfaces()).flat().find((ip) => ip?.family === 'IPv4' && !ip.internal)?.address
const origin = 'http://harness.example.test'
const gpuA = 'c7a2c6e8-e8f0-4b6c-a9cd-6aba97a294a1'
const gpuB = '356b9004-ddd4-43dc-a4ba-8d81cb8f18e6'

function metrics(now = Date.now()) {
  return [
    `nvidia_smi_gpu_info{uuid="${gpuA}",name="Mock GPU A",pci_bus_id="00000000:09:00.0"} 1`,
    `nvidia_smi_gpu_info{uuid="GPU-${gpuB}",name="Mock \\"B\\""} 1`,
    `nvidia_smi_utilization_gpu_ratio{uuid="${gpuA}"} 0.32`,
    `nvidia_smi_utilization_gpu_ratio{uuid="${gpuB}"} 0`,
    `nvidia_smi_memory_used_bytes{uuid="${gpuA}"} 2147483648`,
    `nvidia_smi_memory_total_bytes{uuid="${gpuA}"} 8589934592`,
    `nvidia_smi_memory_free_bytes{uuid="${gpuA}"} 6442450944`,
    `nvidia_smi_temperature_gpu{uuid="${gpuA}"} 63.5`,
    `nvidia_smi_power_draw_watts{uuid="${gpuA}"} 121.4`,
    `nvidia_smi_power_limit_watts{uuid="${gpuA}"} 200`,
    `nvidia_smi_fan_speed_ratio{uuid="${gpuA}"} NaN`,
    `nvidia_smi_last_collect_success_timestamp_seconds ${now / 1000}`,
    'nvidia_smi_last_collect_success 1',
  ].join('\n')
}

function respond(res: ServerResponse, payload: unknown) {
  res.setHeader('Content-Type', typeof payload === 'string' ? 'text/plain' : 'application/json')
  res.end(typeof payload === 'string' ? payload : JSON.stringify(payload))
}

const versions = { version: '0.12.4' }
const catalog = { models: [{
  name: 'fixture:latest', digest: 'fixture-digest', size: 5_000_000_000,
  details: { family: 'fixture-family', quantization_level: 'Q4_K_M' },
}] }
const running = { models: [{ model: 'fixture:latest', digest: 'fixture-digest', size_vram: 3_000_000_000, context_length: 4096 }] }

async function mock(t: TestContext) {
  assert.ok(mockIp)
  const calls: string[] = []
  let exporter = () => metrics()
  const server = createServer((req, res) => {
    const path = req.url ?? ''
    calls.push(path)
    if (path.startsWith('/timeout/')) return
    if (path.startsWith('/offline/')) {
      res.writeHead(503).end()
      return
    }
    if (path.startsWith('/unauthorized/')) {
      res.writeHead(401).end()
      return
    }
    if (path.startsWith('/redirect/')) {
      res.writeHead(302, { Location: '/unexpected' }).end()
      return
    }
    if (path.startsWith('/invalid/')) {
      respond(res, { models: 'invalid' })
      return
    }
    if (path.endsWith('/api/version')) respond(res, versions)
    else if (path.endsWith('/api/tags')) respond(res, path.startsWith('/empty/') ? { models: [] } : catalog)
    else if (path.endsWith('/api/ps')) respond(res, path.startsWith('/empty/') ? { models: [] } : running)
    else if (path.endsWith('/metrics')) respond(res, exporter())
    else res.writeHead(404).end()
  }).listen(0, mockIp)
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  t.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  }))
  return {
    ip: mockIp,
    url: (prefix: string, host = mockIp) => `http://${host}:${port}/${prefix}`,
    calls,
    setExporter: (sample: () => string) => { exporter = sample },
  }
}

test('operator policy rejects unsafe targets, missing pins and unsecured proxy secrets', () => {
  const define = (url: string, addresses: string[], tokenEnv?: string) =>
    createTargetPolicy([{ service: 'ollama', url, addresses, tokenEnv }], [], { COMPUTE_SECRET_TEST: 'fixture' })

  assert.throws(() => define('http://127.0.0.1:11434', ['127.0.0.1']))
  assert.throws(() => define('http://[::1]:11434', ['::1']))
  assert.throws(() => define('https://metadata.google.internal', ['192.0.2.3']))
  assert.throws(() => define('https://compute.example.test', ['169.254.169.254']))
  assert.throws(() => define('https://compute.example.test', ['::ffff:192.0.2.3']))
  assert.throws(() => define('https://user:password@compute.example.test', ['192.0.2.3']))
  assert.throws(() => define('https://compute.example.test?unexpected=true', ['192.0.2.3']))
  assert.throws(() => define('http://192.0.2.3:11434', ['192.0.2.4']))
  assert.throws(() => define('http://192.0.2.3:11434', ['192.0.2.3'], 'COMPUTE_SECRET_TEST'))
  assert.throws(() => createTargetPolicy([
    { service: 'ollama', url: 'https://compute.example.test', addresses: ['192.0.2.3'] },
  ], ['192.0.2.0/24'], {}))
  const policy = define('https://compute.example.test/ollama/', ['192.0.2.3'], 'COMPUTE_SECRET_TEST')
  assert.equal(policy.approvedUrl('ollama', 'https://compute.example.test/ollama'), 'https://compute.example.test/ollama')
  assert.equal(policy.approvedUrl('telemetry', 'https://compute.example.test/ollama'), null)
  assert.equal(policy.approvedUrl('ollama', 'https://compute.example.test/other'), null)
})

test('mock Ollama and exporter use approved paths with bounded requests and normalized errors', {
  skip: !mockIp && 'Requires a local non-loopback interface for an isolated HTTP fixture.',
}, async (t) => {
  const fixture = await mock(t)
  const hostname = 'compute.example.test'
  const bases = ['ollama', 'empty', 'timeout', 'offline', 'invalid', 'unauthorized', 'redirect']
  const policy = createTargetPolicy([
    ...bases.map((name) => ({ service: 'ollama', url: fixture.url(name, hostname), addresses: [fixture.ip] })),
    { service: 'telemetry', url: fixture.url('gpu/metrics', hostname), addresses: [fixture.ip] },
  ], [], {})
  const signal = new AbortController().signal
  const client = createTargetClient(policy, 250, async () => [fixture.ip])
  const adapter = createOllamaAdapter(client)
  const base = (path: string) => fixture.url(path, hostname)
  assert.equal(await adapter.version(base('ollama'), signal), versions.version)
  const models = await adapter.catalog(base('ollama'), signal)
  assert.equal(models[0].diskBytes, 5_000_000_000)
  assert.equal(models[0].quantization, 'Q4_K_M')
  assert.equal((await adapter.running(base('ollama'), signal))[0].vramBytes, 3_000_000_000)
  assert.deepEqual(await adapter.catalog(base('empty'), signal), [])
  assert.deepEqual(await adapter.running(base('empty'), signal), [])
  assert.equal((await createNvidiaAdapter(client)(base('gpu/metrics'), signal)).gpus.length, 2)
  await assert.rejects(adapter.version(base('timeout'), signal), { state: 'timeout' })
  await assert.rejects(adapter.version(base('offline'), signal), { state: 'unreachable' })
  await assert.rejects(adapter.version(base('unauthorized'), signal), { state: 'unauthorized' })
  await assert.rejects(adapter.version(base('redirect'), signal), { state: 'invalid_response' })
  await assert.rejects(adapter.catalog(base('invalid'), signal), { state: 'invalid_response' })
  const before = fixture.calls.length
  await assert.rejects(adapter.version(base('unapproved'), signal), { state: 'blocked' })
  const mixed = createTargetClient(policy, 250, async () => [fixture.ip, '127.0.0.1'])
  await assert.rejects(mixed.read(base('ollama'), 'version', signal), { state: 'blocked' })
  assert.equal(fixture.calls.length, before)
  assert.ok(!fixture.calls.includes('/unexpected'))
})

test('GPU readings preserve identity, real zeroes, missing sensors and last-known data', () => {
  const now = Date.now()
  const initial = parseNvidiaMetrics(metrics(now), now)
  const [a, b] = initial.gpus
  assert.equal(a.uuid, `GPU-${gpuA}`)
  assert.equal(a.utilizationPercent, 32)
  assert.equal(a.coreTemperatureC, 63.5)
  assert.equal(a.powerLimitWatts, 200)
  assert.equal(a.fanPercent, null)
  assert.equal(b.name, 'Mock "B"')
  assert.equal(b.utilizationPercent, 0)
  assert.equal(b.memoryTotalBytes, null)
  const inconsistent = parseNvidiaMetrics(
    metrics(now).replace('6442450944', '8589934592'), now,
  ).gpus[0]
  assert.equal(inconsistent.memoryUsedBytes, null)
  assert.deepEqual(inconsistent.inconsistentFields, ['memoryUsedBytes', 'memoryFreeBytes'])
  assert.equal(parseNvidiaMetrics('process_cpu_seconds_total 12', now).collection, 'missing')
  assert.throws(() => parseNvidiaMetrics('<html>not an exporter</html>', now), { state: 'invalid_response' })

  const fault = parseNvidiaMetrics([
    'nvidia_smi_last_collect_success 0',
    'nvidia_smi_nvml_return_code 15',
    `nvidia_smi_xid_last_timestamp_seconds{uuid="${gpuA}",xid="79"} ${now / 1000}`,
  ].join('\n'), now)
  assert.equal(fault.collection, 'failed')
  const known = mergeGpuSamples({ measuredAt: null, gpus: [] }, initial)
  const failure = mergeGpuSamples(known, fault)
  assert.equal(failure.gpus[0].state, 'faulted')
  assert.equal(failure.gpus[0].xidCode, 79)
  assert.equal(failure.gpus[0].coreTemperatureC, 63.5)
  assert.ok(failure.gpus.every((gpu) => gpu.stale))

  const partial = mergeGpuSamples(known, { ...initial, gpus: [a] })
  assert.equal(partial.gpus[1].state, 'missing')
  assert.equal(partial.gpus[1].stale, true)
})

test('registry API serves several nodes, separates GPU failures, and restricts writes and diagnostics to admins', {
  skip: !(process.env.TEST_DATABASE_URL && mockIp) && 'Set TEST_DATABASE_URL to a migrated test database and enable a local fixture interface.',
  timeout: 20_000,
}, async (t) => {
  const databaseUrl = process.env.TEST_DATABASE_URL
  assert.ok(databaseUrl)
  const fixture = await mock(t)
  const db = createDatabase(databaseUrl)
  const inferenceUrl = 'https://inference.example.test'
  const configuration = readComputeConfig({
    COMPUTE_TARGETS: JSON.stringify([
      ...['primary', 'secondary', 'offline'].map((name) => ({
        service: 'ollama', url: fixture.url(name), addresses: [fixture.ip],
      })),
      { service: 'telemetry', url: fixture.url('gpu'), addresses: [fixture.ip] },
      { service: 'inference', url: inferenceUrl, addresses: [fixture.ip], tokenEnv: 'COMPUTE_SECRET_TEST',
        ollamaResidency: { inventoryUrl: fixture.url('primary'), version: '0.40.3' } },
    ]),
    COMPUTE_SECRET_TEST: 'synthetic-inference',
    COMPUTE_TIMEOUT_MS: '500',
    COMPUTE_GPU_POLL_MS: '3000',
  })
  const compute = createCompute(db, configuration)
  const config = {
    NODE_ENV: 'test' as const, HOST: '127.0.0.1', PORT: 5100,
    DATABASE_URL: databaseUrl, APP_ORIGIN: origin, SESSION_TTL_HOURS: 1,
  }
  const server = createApp(config, db, () => false, compute).listen(0, config.HOST)
  await once(server, 'listening')
  compute.monitor.start()
  const { port } = server.address() as AddressInfo
  const email = `compute-${randomUUID()}@example.test`
  const userEmail = `compute-${randomUUID()}@example.test`
  const password = `fixture-${randomUUID()}`
  const passwordHash = await hashPassword(password)
  const ids = new Set<string>()
  t.after(async () => {
    await compute.monitor.stop()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await db.computeNode.deleteMany({ where: { id: { in: [...ids] } } })
    await db.user.deleteMany({ where: { email: { in: [email, userEmail] } } })
    await db.$disconnect()
  })
  await db.user.createMany({ data: [
    { email, role: 'ADMIN', passwordHash }, { email: userEmail, role: 'USER', passwordHash },
  ] })

  function get(path: string, cookie?: string) {
    return fetch(`http://127.0.0.1:${port}/api${path}`, { headers: cookie ? { Cookie: cookie } : undefined })
  }
  function write(path: string, body: unknown, cookie?: string, method = 'POST', source = origin) {
    return fetch(`http://127.0.0.1:${port}/api${path}`, {
      method,
      headers: { Origin: source, 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body),
    })
  }
  async function login(account: string) {
    const response = await write('/auth/login', { email: account, password })
    assert.equal(response.status, 200)
    return response.headers.get('Set-Cookie')!.split(';')[0]
  }
  async function findStatus(id: string, match: (node: ComputeNodeStatus) => boolean, cookie: string) {
    const deadline = Date.now() + 7000
    while (Date.now() < deadline) {
      const response = await get(`/compute/nodes/${id}/gpus`, cookie)
      assert.equal(response.status, 200)
      const node = await response.json() as ComputeNodeStatus
      if (match(node)) return node
      await wait(125)
    }
    throw new Error('Expected compute status did not arrive')
  }

  assert.equal((await get('/compute/nodes')).status, 401)
  assert.equal((await get('/models')).status, 401)
  const admin = await login(email)
  const user = await login(userEmail)
  const input = {
    name: 'Mock primary', enabled: true, ollamaUrl: fixture.url('primary'), telemetryUrl: fixture.url('gpu/metrics'),
  }
  assert.equal((await write('/compute/nodes', input, user)).status, 403)
  assert.equal((await get('/compute/nodes/configuration', user)).status, 403)
  assert.equal((await get('/compute/nodes', user)).status, 403)
  assert.equal((await get('/models', user)).status, 403)
  assert.equal((await write('/compute/nodes', input, admin, 'POST', 'http://other.example.test')).status, 403)
  assert.equal((await write('/compute/nodes', { ...input, ollamaUrl: fixture.url('unapproved') }, admin)).status, 422)
  async function create(values: typeof input) {
    const response = await write('/compute/nodes', values, admin)
    assert.equal(response.status, 201)
    const node = await response.json() as NodeConfiguration
    ids.add(node.id)
    return node
  }
  const primary = await create(input)
  const secondary = await create({ ...input, name: 'Mock secondary', ollamaUrl: fixture.url('secondary') })
  const offline = await create({ ...input, name: 'Mock offline', ollamaUrl: fixture.url('offline') })
  assert.equal((await write(`/compute/nodes/${primary.id}/check`, {}, user)).status, 403)
  assert.equal((await write(`/compute/nodes/${primary.id}/check`, {}, admin)).status, 202)

  const current = await findStatus(primary.id, (node) => node.backendVersion !== null && node.gpus.length === 2, admin)
  assert.equal(current.gpuState, 'available')
  assert.equal(current.ollama.state, 'reachable')
  assert.ok(!('ollamaUrl' in current) && !('telemetryUrl' in current))
  const managed = { ...input, inference: {
    url: inferenceUrl, enabled: true, drain: false, slots: 1, reserveMiB: 1024,
    models: [{ name: catalog.models[0].name, kinds: ['CHAT'], maxContext: 4096, memoryMiB: 5500 }],
    residency: { mode: 'BOUNDED_TTL', keepAliveSeconds: 10, modelSlots: 1 },
  } }
  const primaryPath = `/compute/nodes/${primary.id}`
  assert.equal((await write(primaryPath, managed, user, 'PUT')).status, 403)
  assert.equal((await write(primaryPath, { ...managed, ollamaUrl: fixture.url('secondary') }, admin, 'PUT')).status, 422)
  const approved = await write(primaryPath, managed, admin, 'PUT')
  assert.equal(approved.status, 200)
  assert.deepEqual((await approved.json()).inference.residency, managed.inference.residency)
  const overview = await (await get('/inference/overview', admin)).json()
  assert.equal(overview.nodes.find((node: { id: string }) => node.id === primary.id).reason, 'RESIDENCY_UNSUPPORTED')
  assert.equal((await write('/compute/nodes', managed, admin)).status, 409)
  await findStatus(secondary.id, (node) => node.ollama.state === 'reachable', admin)
  const unavailable = await findStatus(offline.id, (node) => node.ollama.state === 'unreachable', admin)
  assert.equal(unavailable.backendVersion, null)
  assert.equal((await get('/health')).status, 200)
  assert.equal((await get('/ready')).status, 200)

  // Der zweite Poll der Inventare kann später fertig sein als die Versionsabfrage.
  let inventories: NodeModels[] = []
  for (let attempt = 0; attempt < 30; attempt++) {
    inventories = await (await get('/models', admin)).json() as NodeModels[]
    if ([primary.id, secondary.id].every((id) =>
      inventories.find((list) => list.node.id === id)?.models.some((model) => model.loadState === 'loaded'))) break
    await wait(125)
  }
  for (const id of [primary.id, secondary.id]) {
    const model = inventories.find(({ node }) => node.id === id)?.models[0]
    assert.equal(model?.loadState, 'loaded')
    assert.equal(model.diskBytes, 5_000_000_000)
    assert.equal(model.vramBytes, 3_000_000_000)
  }

  fixture.setExporter(() => 'nvidia_smi_last_collect_success 0\nnvidia_smi_nvml_return_code 15')
  const faulted = await findStatus(primary.id, (node) => node.gpuState === 'unavailable', admin)
  assert.equal(faulted.telemetry.state, 'reachable')
  assert.equal(faulted.ollama.state, 'reachable')
  assert.ok(faulted.gpus.every((gpu) => gpu.stale))
  assert.equal(faulted.gpus[0].coreTemperatureC, 63.5)

  const saved = await write(`/compute/nodes/${primary.id}`, { ...input, enabled: false }, admin, 'PUT')
  assert.equal(saved.status, 200)
  const disabled = await findStatus(primary.id, (node) => node.ollama.state === 'disabled', admin)
  assert.equal(disabled.gpuState, 'disabled')
  assert.equal((await write(`/compute/nodes/${primary.id}/check`, {}, admin)).status, 409)
  const persisted = await db.computeNode.findUniqueOrThrow({ where: { id: primary.id } })
  assert.equal(persisted.enabled, false)
  assert.equal(persisted.ollamaUrl, input.ollamaUrl)
})
