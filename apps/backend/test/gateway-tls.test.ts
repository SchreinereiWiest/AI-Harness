import assert from 'node:assert/strict'
import { randomUUID, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { createServer as createHttpServer } from 'node:http'
import { connect, createServer, type AddressInfo, type Server } from 'node:net'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { createAgentGatewayApp } from '../src/app.js'
import type { Config } from '../src/config.js'
import type { Database } from '../src/db/client.js'
import { createGatewayTlsServer, readGatewayTlsConfig } from '../src/http/gateway-tls.js'
import { startListeners } from '../src/http/listeners.js'
import { readAgentsConfig } from '../src/modules/agents/config.js'
import { createCompute } from '../src/modules/compute/index.js'
import { readComputeConfig } from '../src/modules/compute/config.js'
import { tlsFixture, tlsRequest } from './fixtures/gateway-tls.js'

const loopback = '127.0.0.1'
const callback = '/api/agent-gateway/v1/chat/completions'
const portOf = (server: Server) => (server.address() as AddressInfo).port
const bind = (server: Server) => once(server.listen(0, loopback), 'listening')
const close = (server: Server) => new Promise<void>((resolve) => {
  if (!server.listening) return resolve()
  server.close(() => resolve())
})
const runtimeUrl = 'https://runtime.example.test:8443/hermes'
const agentEnv = {
  AGENT_RUNTIME: JSON.stringify({
    url: runtimeUrl, pin: 'synthetic-pin', alias: 'agent-model', model: { nodeId: randomUUID(), name: 'fixture', digest: 'digest' },
    context: 65536, output: 256, tools: [], toolCalls: 0,
  }),
  AGENT_GATEWAY_TOKEN: 'a'.repeat(64),
  AGENT_DELEGATION_KEY: 'b'.repeat(64),
  COMPUTE_SECRET_HERMES: 'synthetic-outbound',
  COMPUTE_TARGETS: JSON.stringify([{
    service: 'hermes', url: runtimeUrl, addresses: ['192.0.2.10'], tokenEnv: 'COMPUTE_SECRET_HERMES',
  }]),
}
const credentials = {
  Authorization: 'Bearer ' + agentEnv.AGENT_GATEWAY_TOKEN,
  'X-Harness-Run': randomUUID(),
  'X-Harness-Delegation': 'c'.repeat(64),
  'Idempotency-Key': 'fixture',
  'Content-Type': 'application/json',
}
const db = { $queryRaw: async () => [] } as unknown as Database
const compute = createCompute(db, readComputeConfig(agentEnv))
const config: Config = { NODE_ENV: 'test', HOST: loopback, PORT: 0,
  APP_ORIGIN: 'http://harness.example.test', DATABASE_URL: 'postgresql://fixture@localhost/fixture', SESSION_TTL_HOURS: 1 }

test('callback listener fails closed, keeps the two route sets separate and closes both ports', { timeout: 15_000 }, async (t) => {
  const normal = await startListeners(config, db, compute, { AGENT_GATEWAY_TLS_CERT_FILE: 'unused' })
  t.after(() => normal.close())
  assert.equal(normal.gateway, undefined)
  const ready = (port: number) => fetch('http://' + loopback + ':' + port + '/api/ready')
  assert.equal((await ready(portOf(normal.api))).status, 200)

  const tls = await tlsFixture(t)
  const reserved = createServer()
  await bind(reserved)
  t.after(() => close(reserved))
  const gatewayPort = portOf(reserved)
  const env = {
    ...agentEnv, AGENT_GATEWAY_TLS_HOST: loopback, AGENT_GATEWAY_TLS_PORT: String(gatewayPort),
    AGENT_GATEWAY_TLS_CERT_FILE: tls.certFile, AGENT_GATEWAY_TLS_KEY_FILE: tls.keyFile,
  }
  await assert.rejects(startListeners(config, db, compute, agentEnv), /AGENT_GATEWAY_TLS_CERT_FILE/)
  assert.throws(() => readGatewayTlsConfig(gatewayPort, env), /must differ from PORT/)
  assert.throws(() => readGatewayTlsConfig(5100, { ...env, AGENT_GATEWAY_TLS_HOST: 'invalid' }), /TLS_HOST/)
  assert.throws(() => readGatewayTlsConfig(5100, { ...env, AGENT_GATEWAY_TLS_PORT: '65536' }), /TLS_PORT/)
  assert.throws(() => readGatewayTlsConfig(5100, { ...env, AGENT_GATEWAY_TLS_KEY_FILE: 'relative.pem' }), /TLS_KEY_FILE/)
  await assert.rejects(startListeners(config, db, compute, env), { category: 'files_unavailable' })
  await tls.publish(await tls.issue(0))
  await assert.rejects(startListeners(config, db, compute, env), { category: 'certificate_expired' })
  const material = await tls.issue()
  await tls.publish(material)
  await assert.rejects(startListeners(config, db, compute, env), { listener: 'agent_gateway' })
  await close(reserved)

  const apiConflict = { ...config, PORT: portOf(normal.api) }
  await assert.rejects(startListeners(apiConflict, db, compute, env), { listener: 'api' })
  // The first listener must be released when the second bind fails.
  const both = await startListeners(config, db, compute, env)
  t.after(() => both.close())
  assert.ok(both.gateway)
  const apiPort = portOf(both.api)
  assert.equal((await ready(apiPort)).status, 200)
  const browser = await fetch('http://' + loopback + ':' + apiPort + callback, {
    method: 'POST', headers: { ...credentials, Origin: 'https://unrelated.example.test', Cookie: 'test=1',
      'X-Forwarded-Proto': 'https' }, body: '{}',
  })
  assert.equal(browser.status, 404)
  assert.equal((await browser.json()).error.code, 'NOT_FOUND')

  // Copy TLS bytes as a TCP passthrough does. The client sees the backend certificate.
  const passthrough = createServer((client) => {
    const upstream = connect(gatewayPort, loopback)
    client.on('error', () => upstream.destroy())
    upstream.on('error', () => client.destroy())
    client.on('close', () => upstream.destroy())
    upstream.on('close', () => client.destroy())
    client.pipe(upstream).pipe(client)
  })
  await bind(passthrough)
  t.after(() => close(passthrough))
  const preflight = await tlsRequest(portOf(passthrough), callback, tls.ca, { method: 'POST', body: '{}' })
  assert.equal(preflight.fingerprint, material.fingerprint)
  assert.equal(preflight.response.status, 403)
  const rejection = (await preflight.response.json()).error
  assert.equal(rejection.code, 'AGENT_DELEGATION_DENIED')
  assert.equal(rejection.requestId, preflight.response.headers.get('x-request-id'))
  for (const [path, method] of [['/api/health', 'GET'], ['/api/ready', 'GET'], ['/api/auth/login', 'POST'],
    ['/api/admin/access', 'GET'], ['/api/compute/nodes', 'GET'], ['/api/voice/status', 'GET'], ['/', 'GET']]) {
    const { response } = await tlsRequest(gatewayPort, path, tls.ca, { method })
    assert.equal(response.status, 404)
    await response.body?.cancel()
  }
  await assert.rejects(tlsRequest(gatewayPort, callback, tls.ca, { ca: undefined }), { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' })
  await assert.rejects(tlsRequest(gatewayPort, callback, tls.ca, { servername: 'other.example.test' }),
    { code: 'ERR_TLS_CERT_ALTNAME_INVALID' })
  await assert.rejects(tlsRequest(gatewayPort, callback, tls.ca, { minVersion: 'TLSv1.1', maxVersion: 'TLSv1.1' }))
  const forged = { ...credentials, 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '192.0.2.41' }
  await assert.rejects(fetch('http://' + loopback + ':' + gatewayPort + callback, { method: 'POST', headers: forged,
    body: '{}' }))

  // Exercise the socket check directly even if a future wiring mistake mounts the S2S app on HTTP.
  const agents = readAgentsConfig(compute.policy, agentEnv)!
  const plain = createHttpServer(createAgentGatewayApp(db, agents, () => true, () => false))
  await bind(plain)
  t.after(() => close(plain))
  const denied = await fetch('http://' + loopback + ':' + portOf(plain) + callback,
    { method: 'POST', headers: forged, body: '{}' })
  assert.equal(denied.status, 403)
  assert.equal((await denied.json()).error.code, 'AGENT_DELEGATION_DENIED')

  const stopping = both.close()
  assert.equal(both.close(), stopping)
  await stopping
  await assert.rejects(ready(apiPort))
  await assert.rejects(tlsRequest(gatewayPort, callback, tls.ca), { code: 'ECONNREFUSED' })
})

test('TLS reload follows Secret symlinks, preserves an open SSE response and tracks expiry', { timeout: 10_000 }, async (t) => {
  const tls = await tlsFixture(t)
  const original = await tls.issue()
  const replacement = await tls.issue(4)
  const expired = await tls.issue(0)
  await tls.publish(original)
  let time = Date.now()
  let finish: (() => void) | undefined
  const listener = await createGatewayTlsServer({ ...tls, host: loopback, port: 0 }, (req, res) => {
    if (req.url === '/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: open\n\n')
      finish = () => res.end('data: continued\n\n')
    } else {
      res.writeHead(204).end()
    }
  }, { intervalMs: 20, now: () => time })
  t.after(async () => {
    listener.stopReload()
    listener.server.closeAllConnections()
    await close(listener.server)
  })
  assert.equal(listener.ready(), false)
  await bind(listener.server)
  assert.equal(listener.ready(), true)
  const port = portOf(listener.server)
  const stream = await tlsRequest(port, '/stream', tls.ca)
  assert.equal(stream.fingerprint, original.fingerprint)
  const reader = stream.response.body!.getReader()
  const decoder = new TextDecoder()
  assert.equal(decoder.decode((await reader.read()).value), 'data: open\n\n')
  for (const invalid of [{ cert: replacement.cert, key: original.key }, expired, { cert: replacement.cert },
    { cert: Buffer.concat([replacement.leaf, original.leaf]), key: replacement.key }]) {
    await tls.publish(invalid)
    await wait(100)
    assert.equal((await tlsRequest(port, '/', tls.ca)).fingerprint, original.fingerprint)
    assert.equal(listener.ready(), true)
  }
  await tls.publish(replacement)
  let fingerprint: string | undefined
  for (let attempt = 0; attempt < 30 && fingerprint !== replacement.fingerprint; attempt++) {
    await wait(20)
    fingerprint = (await tlsRequest(port, '/', tls.ca)).fingerprint
  }
  assert.equal(fingerprint, replacement.fingerprint)
  assert.ok(finish)
  finish()
  assert.equal(decoder.decode((await reader.read()).value), 'data: continued\n\n')
  assert.equal((await reader.read()).done, true)
  time = new X509Certificate(replacement.leaf).validToDate.getTime()
  assert.equal(listener.ready(), false)
  listener.stopReload()
})
