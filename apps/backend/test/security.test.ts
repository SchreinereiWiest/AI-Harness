import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes, randomUUID, generateKeyPairSync, verify } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, type TestContext } from 'node:test'
import { createTargetPolicy } from '../src/adapters/compute/policy.js'
import { createTargetClient } from '../src/adapters/compute/transport.js'
import { createApp, createEnrollmentApp } from '../src/app.js'
import { createDatabase } from '../src/db/client.js'
import { readAgentsConfig } from '../src/modules/agents/config.js'
import { agentPool, runtimeCandidates } from '../src/modules/agents/pool.js'
import { locked } from '../src/modules/agents/store.js'
import { hashPassword } from '../src/modules/auth/password.js'
import { makeExchange } from '../src/modules/enrollment/router.js'
import { appClientCertificate } from '../src/modules/security/lifecycle.js'
import { activeAppDeployment } from '../src/modules/integrations/registry.js'
import { rewrapCredentials, seal, unseal, vault } from '../src/modules/security/credentials.js'
import { digest } from '../src/modules/security/pki.js'
import { securityZones } from '../src/modules/security/zones.js'

const origin = 'https://harness.example.test'
const databaseUrl = process.env.TEST_DATABASE_URL
const dbTest = { skip: databaseUrl ? false : 'Set TEST_DATABASE_URL to a migrated test database.' }

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'harness-security-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const file = (name: string, value: string) => {
    const path = join(directory, name)
    writeFileSync(path, value, { mode: 0o600 })
    return path
  }
  const installation = { id: randomUUID(), fence: randomUUID() }
  const keys = { a: randomBytes(32).toString('hex'), b: randomBytes(32).toString('hex') }
  const env = {
    SECURITY_INSTALLATION_FILE: file('installation.json', JSON.stringify(installation)),
    SECURITY_KEYRING_FILE: file('keyring.json', JSON.stringify({ current: 'a', keys })),
    SECURITY_ZONES_FILE: file('zones.json', JSON.stringify({ denied: ['10.91.12.8/32'], zones: [
      { id: 'private-test', kinds: ['APP_HOME', 'NODE'], dnsSuffix: 'example.test', networks: ['10.91.12.0/28'], ports: [443] },
    ] })),
  }
  return { env, file, keys, installation, directory }
}

test('vault authenticates ciphertext and binds it to the installation, tenant, type, ID and revision', () => {
  const key = randomBytes(32).toString('hex')
  const installation = randomUUID()
  const service = { id: randomUUID(), kind: 'APP_HOME', tenant: randomUUID() }
  const envelope = { id: randomUUID(), kind: 'APP_BEARER' as const, revision: 1, expiresAt: null, keyId: 'v1' }
  const token = randomBytes(32)
  const encrypted = seal(key, installation, service, envelope, token)
  assert.deepEqual(unseal(key, installation, service, encrypted), token)
  assert.notDeepEqual(encrypted.ciphertext, token)
  assert.notDeepEqual(encrypted.nonce, seal(key, installation, service, envelope, token).nonce)
  for (const [candidate, scope, owner, bound] of [
    [randomBytes(32).toString('hex'), installation, service, encrypted],
    [undefined, installation, service, encrypted],
    [key, randomUUID(), service, encrypted],
    [key, installation, { ...service, id: randomUUID() }, encrypted],
    [key, installation, { ...service, tenant: randomUUID() }, encrypted],
    [key, installation, service, { ...encrypted, id: randomUUID() }],
    [key, installation, service, { ...encrypted, kind: 'COMPUTE_BEARER' as const }],
    [key, installation, service, { ...encrypted, revision: 2 }],
    [key, installation, service, { ...encrypted, tag: randomBytes(16) }],
  ] as const) {
    assert.throws(() => unseal(candidate, scope, owner, bound), { code: 'SECURITY_BOOTSTRAP_UNAVAILABLE' })
  }
})

test('managed targets enforce configured service DNS, port and network boundaries', t => {
  const { env } = fixture(t)
  const policy = securityZones(env)
  const target = policy.endpoint('private-test', 'APP_HOME', 'https://house.example.test')
  assert.equal(target.key, 'https://house.example.test')
  assert.equal(target.address('10.91.12.7'), true)
  for (const address of ['10.91.12.8', '10.91.12.30', '169.254.169.254', '127.0.0.1', '::ffff:10.91.12.7']) {
    assert.equal(target.address(address), false)
  }
  for (const url of ['http://house.example.test', 'https://example.test', 'https://house.example.test.other.test',
    'https://house.example.test:5432', 'https://user@house.example.test', 'https://house.example.test/path',
    'https://metadata.example.test', 'https://kubernetes.example.test', 'https://house.example.test/?url=x']) {
    assert.throws(() => policy.endpoint('private-test', 'APP_HOME', url), { code: 'SECURITY_INPUT_INVALID' })
  }
  assert.throws(() => policy.endpoint('private-test', 'COMPUTE_HERMES', target.key), { code: 'SECURITY_INPUT_INVALID' })
})

test('admin actions enforce role, origin, password, write-only values, revisions and restore fencing', dbTest, async t => {
  const { env, keys, installation, file } = fixture(t)
  const db = createDatabase(databaseUrl!)
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  const api = createApp({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: 5100,
    DATABASE_URL: databaseUrl!, APP_ORIGIN: origin, SESSION_TTL_HOURS: 1 }, db).listen(0, '127.0.0.1')
  await once(api, 'listening')
  const send = (path: string, init?: RequestInit) => fetch('http://127.0.0.1:' + (api.address() as AddressInfo).port + '/api' + path, init)
  const password = 'test-' + randomUUID()
  const passwordHash = await hashPassword(password)
  const admin = await db.user.create({ data: { email: randomUUID() + '@example.test', role: 'ADMIN', passwordHash } })
  const viewer = await db.user.create({ data: { email: randomUUID() + '@example.test', passwordHash } })
  let identity: string | undefined
  t.after(async () => {
    await new Promise<void>(resolve => api.close(() => resolve()))
    if (identity) {
      await db.serviceCredential.deleteMany({ where: { serviceId: identity } })
      await db.serviceIdentity.delete({ where: { id: identity } })
    }
    await db.securityInstallation.deleteMany({ where: { id: installation.id } })
    await db.user.deleteMany({ where: { id: { in: [admin.id, viewer.id] } } })
    await db.$disconnect()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  await db.securityInstallation.create({ data: installation })
  const login = async (email: string) => (await send('/auth/login', { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }),
  })).headers.get('set-cookie')!.split(';')[0]!
  const cookie = await login(admin.email)
  assert.equal((await send('/security')).status, 401)
  assert.equal((await send('/security', { headers: { Cookie: await login(viewer.email) } })).status, 403)
  const change = (path: string, input: object, method = 'POST', requestOrigin = origin) => send('/security' + path, {
    method, headers: { Origin: requestOrigin, Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  })
  const registration = { ref: 'home-' + randomBytes(4).toString('hex'), name: 'Synthetic Home', kind: 'APP_HOME',
    zone: 'private-test', endpoint: 'https://house.example.test', app: { type: 'HOME' } }
  assert.equal((await change('/services', { ...registration, password }, 'POST', 'https://other.example.test')).status, 403)
  assert.equal((await change('/services', { ...registration, password: 'wrong-password' })).status, 403)
  const created = await change('/services', { ...registration, password })
  assert.equal(created.status, 201)
  const service = await created.json()
  identity = service.id
  assert.equal(service.state, 'PENDING')
  const token = randomBytes(32).toString('base64url')
  const to = '/services/' + identity
  const body = { kind: 'APP_BEARER', value: token, serviceRevision: 1, revision: 0, password }
  const responses = await Promise.all([change(to + '/credentials', body, 'PUT'), change(to + '/credentials', body, 'PUT')])
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409])
  const meta = await responses.find(response => response.ok)!.json()
  const stored = await db.serviceCredential.findUniqueOrThrow({ where: { id: meta.id } })
  assert.equal(stored.revision, 1)
  assert.equal(stored.nonce.length, 12)
  assert.notEqual(Buffer.from(stored.ciphertext).toString('utf8'), token)
  assert.equal(meta.ciphertext, undefined)
  assert.equal(meta.value, undefined)
  const summary = await send('/security', { headers: { Cookie: cookie } })
  assert.equal(summary.headers.get('Cache-Control'), 'no-store')
  assert.ok(!(await summary.text()).includes(token))
  assert.equal((await change(to + '/state', { revision: 2, state: 'ACTIVE', confirm: true, password })).status, 409)
  assert.equal((await vault(db, env).material(service.id, 2, ['APP_BEARER'], true)).get('APP_BEARER'), token)
  file('keyring.json', JSON.stringify({ current: 'b', keys: { b: keys.b } }))
  await assert.rejects(() => vault(db, env).material(service.id, 2, ['APP_BEARER'], true), { code: 'SECURITY_BOOTSTRAP_UNAVAILABLE' })
  file('keyring.json', JSON.stringify({ current: 'b', keys }))
  assert.equal(await rewrapCredentials(db, env), 1)
  file('keyring.json', JSON.stringify({ current: 'b', keys: { b: keys.b } }))
  assert.equal((await vault(db, env).material(service.id, 2, ['APP_BEARER'], true)).get('APP_BEARER'), token)
  assert.equal((await change(to + '/credentials/' + meta.id + '/revoke', { revision: 1, confirm: true, password })).status, 204)
  await assert.rejects(() => vault(db, env).material(service.id, 3, ['APP_BEARER'], true), { code: 'SERVICE_CREDENTIAL_UNAVAILABLE' })
  file('installation.json', JSON.stringify({ ...installation, fence: randomUUID() }))
  assert.deepEqual(await activeAppDeployment(db, env), { targets: [], grants: [] })
  assert.equal((await change(to + '/state', { revision: 3, state: 'ACTIVE', confirm: true, password })).status, 503)
})

test('node enrollment issues a verified client leaf, consumes an exchange and revokes authenticated heartbeats', dbTest, async t => {
  const { env: config, file, directory, installation } = fixture(t)
  const db = createDatabase(databaseUrl!)
  const keys = generateKeyPairSync('ed25519')
  const root = join(directory, 'ca.pem')
  const rootKey = join(directory, 'ca.key')
  const serverKey = join(directory, 'server.key')
  const serverPem = join(directory, 'server.pem')
  const serverCsr = join(directory, 'server.csr')
  const run = (arguments_: string[]) => execFileSync('openssl', arguments_, { stdio: 'pipe' })
  run(['req', '-new', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-noenc', '-days', '2',
    '-subj', '/CN=Harness test CA', '-keyout', rootKey, '-out', root, '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign'])
  run(['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-noenc',
    '-subj', '/CN=127.0.0.1', '-keyout', serverKey, '-out', serverCsr])
  const extensions = file('server.ext', 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n')
  run(['x509', '-req', '-in', serverCsr, '-CA', root, '-CAkey', rootKey, '-CAcreateserial', '-days', '1', '-extfile', extensions, '-out', serverPem])
  const tls = { key: readFileSync(serverKey), cert: readFileSync(serverPem), ca: readFileSync(root) }
  const brokerToken = randomBytes(32).toString('base64url')
  let issues = 0
  const issuer = createServer(tls, async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk)
    try {
      assert.ok(req.url === '/v1/test-pki/sign/client' || req.url === '/v1/test-pki/sign/app')
      assert.equal(req.headers['x-vault-token'], brokerToken)
      const input = JSON.parse(Buffer.concat(chunks).toString())
      assert.match(input.common_name, /^(app-)?[a-f0-9-]{36}\.nodes\.example\.test$/)
      assert.equal(input.common_name, input.alt_names)
      const stem = 'issued-' + ++issues
      const csr = file(stem + '.csr', input.csr)
      const leaf = join(directory, stem + '.pem')
      const ext = file(stem + '.ext', 'subjectAltName=DNS:' + input.alt_names + '\nextendedKeyUsage=clientAuth\nbasicConstraints=CA:FALSE\n')
      run(['x509', '-req', '-in', csr, '-CA', root, '-CAkey', rootKey, '-CAcreateserial', '-days', '1',
        '-subj', '/CN=' + input.common_name, '-extfile', ext, '-out', leaf])
      res.end(JSON.stringify({ data: { certificate: readFileSync(leaf, 'utf8'), ca_chain: [readFileSync(root, 'utf8')] } }))
    } catch { res.statusCode = 400; res.end() }
  }).listen(0, '127.0.0.1')
  await once(issuer, 'listening')
  const env = { ...config, SECURITY_NODE_CA_FILE: root, SECURITY_ISSUER_CA_FILE: root,
    SECURITY_ISSUER_TOKEN_FILE: file('broker-token', brokerToken),
    SECURITY_ISSUER_FILE: file('issuer.json', JSON.stringify({
      origin: 'https://127.0.0.1:' + (issuer.address() as AddressInfo).port, mount: 'test-pki', identityDomain: 'nodes.example.test',
      roles: { NODE_CLIENT: 'client', GATEWAY_CLIENT: 'gateway', NODE_SERVER: 'server', RELAY_SERVER: 'relay', APP_CLIENT: 'app' },
    })),
    SECURITY_DESIRED_KEY_FILE: file('desired-key.pem', keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()),
    SECURITY_ENROLLMENT_PORT: '5445', SECURITY_APP_CERTIFICATES_ENABLED: '1',
  }
  const router = createServer({ ...tls, requestCert: true, rejectUnauthorized: false }, createEnrollmentApp(db, env)).listen(0, '127.0.0.1')
  await once(router, 'listening')
  await db.securityInstallation.create({ data: installation })
  const nodeId = randomUUID()
  const node = await db.serviceIdentity.create({ data: { ref: 'node-' + randomBytes(4).toString('hex'), kind: 'NODE',
    name: 'Synthetic Node', nodeId, zone: 'private-test', tenant: 'installation', endpoint: 'https://node.example.test' } })
  const app = await db.serviceIdentity.create({ data: { ref: 'home-' + randomBytes(4).toString('hex'), kind: 'APP_HOME',
    name: 'Synthetic App', zone: 'private-test', tenant: 'installation', endpoint: 'https://home.example.test',
    config: { type: 'HOME', clientTls: true } } })
  const extraNodes: string[] = []
  t.after(async () => {
    await Promise.all([issuer, router].map(server => new Promise<void>(resolve => server.close(() => resolve()))))
    await db.serviceExchange.deleteMany({ where: { serviceId: { in: [node.id, ...extraNodes] } } })
    await db.serviceCertificate.deleteMany({ where: { serviceId: { in: [node.id, app.id, ...extraNodes] } } })
    await db.serviceCredential.deleteMany({ where: { serviceId: app.id } })
    await db.serviceIdentity.deleteMany({ where: { id: { in: [node.id, app.id, ...extraNodes] } } })
    await db.securityInstallation.delete({ where: { id: installation.id } })
    await db.$disconnect()
  })
  const send = (path: string, value: object, auth?: { cert: string; key: Buffer }) => new Promise<{ status: number; body: any }>((resolve, reject) => {
    const client = request({ host: '127.0.0.1', port: (router.address() as AddressInfo).port, ca: tls.ca,
      ...auth, method: 'POST', path: '/enrollment/v1/' + path,
      headers: { 'Content-Type': 'application/json' }, agent: false,
    }, async response => {
      const chunks: Buffer[] = []
      for await (const chunk of response as AsyncIterable<Buffer>) chunks.push(chunk)
      resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()) })
    })
    client.on('error', reject)
    client.end(JSON.stringify(value))
  })
  const exchange = await makeExchange(db, node.id, node.revision, randomUUID(), false, env)
  const key = join(directory, 'node.key')
  const csrFile = join(directory, 'node.csr')
  run(['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-noenc',
    '-subj', '/CN=caller-controlled', '-out', csrFile, '-keyout', key])
  const csr = readFileSync(csrFile, 'utf8')
  const attempt = { version: 1, code: exchange.code, csrFingerprint: digest(csr) }
  const at = 'exchanges/' + exchange.id + '/'
  assert.equal((await send(at + 'challenge', { ...attempt, code: 'a'.repeat(43) })).status, 403)
  const challenge = await send(at + 'challenge', attempt)
  assert.equal(challenge.status, 200)
  const claim = { ...attempt, csr, challenge: challenge.body.challenge }
  assert.equal((await send(at + 'claim', { ...claim, challenge: 'b'.repeat(43) })).status, 403)
  const paired = await send(at + 'claim', claim)
  assert.equal(paired.status, 200)
  assert.equal(paired.body.nodeId, nodeId)
  assert.ok(verify(null, Buffer.from(paired.body.config, 'base64url'), keys.publicKey, Buffer.from(paired.body.signature, 'base64url')))
  assert.equal(JSON.parse(Buffer.from(paired.body.config, 'base64url').toString()).state, 'PENDING')
  const duplicate = await send(at + 'claim', claim)
  assert.equal(duplicate.body.client.fingerprint, paired.body.client.fingerprint)
  assert.equal(issues, 1)
  assert.equal((await send(at + 'challenge', attempt)).status, 403)
  const inventory = { contract: 1, cpu: 8, ramMiB: 4096, gpus: [{ id: 'synthetic-gpu', memoryMiB: 4096 }], providers: [] }
  assert.equal((await send('heartbeat', inventory)).status, 403)
  const client = { cert: paired.body.client.certificate, key: readFileSync(key) }
  assert.equal((await send('heartbeat', inventory, client)).status, 200)
  assert.equal((await db.serviceIdentity.findUniqueOrThrow({ where: { id: node.id } })).state, 'PENDING')
  await db.serviceCertificate.updateMany({ where: { serviceId: node.id }, data: { state: 'REVOKED' } })
  assert.equal((await send('heartbeat', inventory, client)).status, 403)
  const appLeaf = await appClientCertificate(db, app.id, 1, env, randomUUID())
  assert.equal(appLeaf.role, 'APP_CLIENT')
  assert.equal(issues, 2)
  const bundle = await vault(db, env).material(app.id, 2, ['TLS_CLIENT_KEY'], true)
  assert.ok(bundle.get('TLS_CLIENT_KEY')?.includes('BEGIN PRIVATE KEY'))
  assert.ok(!JSON.stringify(appLeaf).includes('PRIVATE KEY'))
  if (process.env.HARNESS_TEST_NODE_CLI) {
    const second = await db.serviceIdentity.create({ data: { ref: 'native-' + randomBytes(4).toString('hex'), kind: 'NODE',
      name: 'Synthetic Native Node', nodeId: randomUUID(), zone: 'private-test', tenant: 'installation',
      endpoint: 'https://native.example.test' } })
    extraNodes.push(second.id)
    const invitation = await makeExchange(db, second.id, second.revision, randomUUID(), false, env)
    const binary = process.env.HARNESS_TEST_NODE_CLI
    const script = fileURLToPath(new URL('../../node-enrollment/harness_node.py', import.meta.url))
    const localState = join(directory, 'native-state')
    const publicKey = file('desired-public.pem', keys.publicKey.export({ type: 'spki', format: 'pem' }).toString())
    const args = [script, '--state', localState, '--origin', 'https://127.0.0.1:' + (router.address() as AddressInfo).port,
      '--ca', root, '--desired-key', publicKey]
    const native = spawn(binary, [...args, '--exchange', invitation.id, '--code-stdin', 'init'],
      { stdio: ['pipe', 'pipe', 'pipe'] })
    const exit = once(native, 'close')
    native.stdin.end(invitation.code + '\n')
    let output = ''
    native.stdout.on('data', chunk => { output += chunk })
    assert.deepEqual(await exit, [0, null])
    assert.ok(!output.includes(invitation.code))
    const status = execFileSync(binary, [script, '--state', localState, 'status'], { encoding: 'utf8' })
    assert.equal(JSON.parse(status).nodeId, second.nodeId)
    assert.equal((await db.serviceCertificate.count({ where: { serviceId: second.id, state: 'CURRENT' } })), 1)
    assert.equal(issues, 3)
  }
})

test('two runtime identities reserve distinct slots and lose admission on stale heartbeat or revoked peer', dbTest, async t => {
  const { env, installation } = fixture(t)
  const db = createDatabase(databaseUrl!)
  const old = process.env.SECURITY_INSTALLATION_FILE
  process.env.SECURITY_INSTALLATION_FILE = env.SECURITY_INSTALLATION_FILE
  const ids = { owner: randomUUID(), session: randomUUID(), definition: 'pool-' + randomUUID() }
  const created: string[] = []
  t.after(async () => {
    await db.agentRun.deleteMany({ where: { sessionId: ids.session } })
    await db.agentSession.deleteMany({ where: { id: ids.session } })
    await db.agentDefinition.deleteMany({ where: { id: ids.definition } })
    await db.user.deleteMany({ where: { id: ids.owner } })
    await db.serviceCertificate.deleteMany({ where: { serviceId: { in: created } } })
    await db.serviceIdentity.deleteMany({ where: { id: { in: created } } })
    await db.securityInstallation.deleteMany({ where: { id: installation.id } })
    await db.$disconnect()
    if (old === undefined) delete process.env.SECURITY_INSTALLATION_FILE
    else process.env.SECURITY_INSTALLATION_FILE = old
  })
  await db.securityInstallation.create({ data: installation })
  const nodes = []
  for (const host of ['runtime-a', 'runtime-b']) {
    const nodeId = randomUUID()
    const base = { nodeId, zone: 'private-test', tenant: 'installation', state: 'ACTIVE' as const }
    const identity = await db.serviceIdentity.create({ data: { ...base, ref: host, name: host, kind: 'NODE',
      observedAt: new Date(), endpoint: 'https://' + host + '.example.test' } })
    created.push(identity.id)
    const fingerprint = randomBytes(32).toString('hex')
    await db.serviceCertificate.create({ data: { serviceId: identity.id, fingerprint, serial: '01',
      issuer: 'synthetic CA record', role: 'GATEWAY_CLIENT', name: host + '.example.test', epoch: 1, state: 'CURRENT',
      certificate: '', validFrom: new Date(Date.now() - 60000), expiresAt: new Date(Date.now() + 60000),
    } })
    const runtime = await db.serviceIdentity.create({ data: { ...base, ref: host + '-hermes', name: host + ' Hermes',
      kind: 'COMPUTE_HERMES', endpoint: 'https://' + host + '.example.test/hermes', testedRevision: 1, managedAt: new Date(),
    } })
    created.push(runtime.id)
    nodes.push({ nodeId, identity: identity.id, fingerprint, runtime: runtime.id })
  }
  await db.user.create({ data: { id: ids.owner, email: randomUUID() + '@example.test', passwordHash: 'synthetic' } })
  await db.agentDefinition.create({ data: { id: ids.definition, name: 'Pool test' } })
  await db.agentSession.create({ data: { id: ids.session, agentId: ids.definition, ownerId: ids.owner } })
  const runs = await Promise.all([0, 1, 2].map(() => db.agentRun.create({ data: {
    sessionId: ids.session, idempotencyKey: randomUUID(), fingerprint: '', profile: '', agentVersion: 1,
    deadline: new Date(Date.now() + 60000),
  } })))
  const keys = generateKeyPairSync('ed25519')
  const config = readAgentsConfig(createTargetPolicy([], [], {}), {
    AGENT_RUNTIME_POOL: '1', AGENT_DELEGATION_KEY: randomBytes(32).toString('hex'),
    AGENT_MANIFEST_KEY_FILE: fixture(t).file('manifest-key.pem', keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()),
    AGENT_RUNTIME: JSON.stringify({ url: 'https://unused.example.test', pin: 'synthetic-pin', alias: 'fixture',
      model: { nodeId: nodes[1]!.nodeId, name: 'fixture-model', digest: 'synthetic-digest' }, context: 4096, output: 256 }),
  })
  assert.ok(config?.pool)
  const pool = agentPool(db, createTargetClient(createTargetPolicy([], [], {}), 250), config)
  const candidates = await runtimeCandidates(db)
  assert.equal(candidates.length, 2)
  const reserve = (entry: typeof candidates[number], runId: string) => locked(db, async tx => {
    if (!await pool.reserve(tx, entry)) return false
    await tx.agentRun.update({ where: { id: runId }, data: { runtimeServiceId: entry.id, runtimeNodeId: entry.nodeId,
      runtimeRevision: entry.revision, runtimeEpoch: entry.epoch, status: 'RUNNING' } })
    return true
  })
  const concurrent = await Promise.all(runs.slice(0, 2).map(run => reserve(candidates[0]!, run.id)))
  assert.deepEqual(concurrent.sort(), [false, true])
  assert.equal(await reserve(candidates[1]!, runs[2]!.id), true)
  await db.serviceCertificate.update({ where: { fingerprint: nodes[0]!.fingerprint }, data: { state: 'REVOKED' } })
  assert.deepEqual((await runtimeCandidates(db)).map(entry => entry.id), [nodes[1]!.runtime])
  await db.serviceIdentity.update({ where: { id: nodes[1]!.identity }, data: { observedAt: new Date(Date.now() - 160000) } })
  assert.deepEqual(await runtimeCandidates(db), [])
})
