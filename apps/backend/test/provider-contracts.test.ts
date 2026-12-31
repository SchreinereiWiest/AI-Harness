import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, randomBytes, randomUUID, sign, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { crc32, deflateSync } from 'node:zlib'
import { z } from 'zod'
import { createDatabase } from '../src/db/client.js'
import type { ComputeModule } from '../src/modules/compute/index.js'
import { readAppImage } from '../src/modules/integrations/compute-artifacts.js'
import { approveComputePairing, createAppComputeListener } from '../src/modules/integrations/compute-service.js'
import { cpProof } from '../src/modules/security/pairing/cp-protocol.js'
import { designProofBytes } from '../src/modules/security/pairing/design-protocol.js'
import { tradingProof } from '../src/modules/security/pairing/trading-protocol.js'
import { certFingerprint, digest } from '../src/modules/security/pki.js'
import { tlsFixture, tlsRequest } from './fixtures/gateway-tls.js'

const url = process.env.TEST_DATABASE_URL
const root = '/api/app-compute/v1'
const suiteCheckout = process.env.MDS_CHECKOUT

function png() {
  const shape = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])
  const chunk = (name: string, body: Buffer) => {
    const contents = Buffer.concat([Buffer.from(name), body])
    const length = Buffer.alloc(4)
    length.writeUInt32BE(body.length)
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(contents))
    return Buffer.concat([length, contents, crc])
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', shape),
    chunk('IDAT', deflateSync(Buffer.alloc(4))), chunk('IEND', Buffer.alloc(0))])
}

test('versioned M5 partner fixtures bind exact bytes and profiles', async () => {
  const fixtures = JSON.parse(await readFile(new URL('../../../contracts/m5/v1/fixtures.json', import.meta.url), 'utf8'))
  assert.equal(fixtures.version, '1.0.0')
  const { artifactCompute, carpenters, designService, trading } = fixtures
  const binding = artifactCompute.binding
  assert.equal(digest(JSON.stringify(binding)), artifactCompute.bindingHash)
  assert.equal(digest(designProofBytes(designService.input, designService.challenge)), designService.transcriptSha256)
  const key = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const claims = (proof: string) => JSON.parse(Buffer.from(proof.split('.')[1]!, 'base64url').toString('utf8'))
  const identity = { aud: binding.audience, tenant: binding.tenant, instance: binding.clientId, pairing: binding.id }
  const cp = claims(cpProof(key, identity, carpenters.operation, carpenters.body, binding.assetHash))
  assert.equal(cp.bodyHash, carpenters.bodyHash)
  const tc = { instanceId: binding.clientId, tenantId: binding.tenant, accountId: binding.subject,
    audience: 'urn:tradingcockpit:' + binding.project, pairingId: binding.id, scopes: ['watchlist.read' as const],
    credential: { id: binding.assetId, version: 1, certificateFingerprint: binding.assetHash, expiresAt: '2027-01-01T00:00:00.000Z', confirmBy: null } }
  const signed = claims(tradingProof(key, tc, { account: tc, run: binding.id, step: binding.assetId, operation: trading.operation,
    purpose: 'trading-research', method: trading.method, path: trading.target }))
  assert.equal(signed.target, trading.target)
  assert.equal(signed.bodyHash, trading.bodyHash)
})

test('Design Compute v1 pairs over mTLS and fences uploads, jobs and rotation in PostgreSQL', {
  skip: !url && 'Set TEST_DATABASE_URL to a migrated test database.', timeout: 35_000,
}, async t => {
  const db = createDatabase(url!)
  const directory = await mkdtemp(join(tmpdir(), 'harness-compute-wire-'))
  const tenant = randomUUID(), subject = randomUUID(), project = randomUUID(), owner = randomUUID(), node = randomUUID()
  const run = randomUUID(), audience = 'urn:fixture:harness-compute'
  const assetId = randomUUID()
  const pki = await tlsFixture(t)
  const serverLeaf = suiteCheckout ? await pki.issue(2, 'serverAuth', 'IP:127.0.0.1') : await pki.issue()
  const vaultLeaf = await pki.issue(2, 'serverAuth', 'IP:127.0.0.1')
  const bootstrap = await pki.issue(2, 'clientAuth', 'URI:urn:harness:app-compute-bootstrap:' + tenant)
  const outsider = await pki.issue(2, 'clientAuth', 'URI:urn:harness:app-compute-bootstrap:' + randomUUID())
  const file = async (label: string, value: string | Buffer) => {
    const path = join(directory, label)
    await writeFile(path, value, { mode: 0o600 })
    return path
  }
  const install = { id: randomUUID(), fence: randomUUID() }
  const issuerToken = randomBytes(32).toString('base64url')
  let issues = 0
  const broker = createServer({ cert: vaultLeaf.cert, key: vaultLeaf.key }, async (req, res) => {
    try {
      assert.equal(req.url, '/v1/fixture/sign/design-compute')
      assert.equal(req.headers['x-vault-token'], issuerToken)
      const chunks: Buffer[] = []
      for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk)
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      assert.match(input.uri_sans, /^urn:harness:app-compute:[a-f0-9-]{36}$/)
      assert.equal(input.exclude_cn_from_sans, true)
      const signed = await pki.signCsr(input.csr, input.common_name, 2, 'clientAuth', 'URI:' + input.uri_sans)
      issues++
      res.end(JSON.stringify({ data: { certificate: signed.leaf.toString(), ca_chain: [pki.issuer.toString(), pki.ca.toString()] } }))
    } catch { res.statusCode = 400; res.end() }
  })
  broker.listen(0, '127.0.0.1')
  await once(broker, 'listening')
  const port = (server: typeof broker) => (server.address() as AddressInfo).port
  const ca = await file('root.pem', pki.ca)
  const env = {
    SECURITY_INSTALLATION_FILE: await file('installation.json', JSON.stringify(install)),
    SECURITY_KEYRING_FILE: await file('keyring.json', JSON.stringify({ current: 'fixture', keys: { fixture: randomBytes(32).toString('hex') } })),
    SECURITY_NODE_CA_FILE: ca, SECURITY_ISSUER_CA_FILE: ca, SECURITY_ISSUER_TOKEN_FILE: await file('issuer-token', issuerToken),
    SECURITY_ISSUER_FILE: await file('issuer.json', JSON.stringify({
      origin: 'https://127.0.0.1:' + port(broker), mount: 'fixture', identityDomain: 'nodes.example.test', appComputeTtlHours: 48,
      roles: { NODE_CLIENT: 'node', GATEWAY_CLIENT: 'gateway', NODE_SERVER: 'server', RELAY_SERVER: 'relay', APP_COMPUTE_CLIENT: 'design-compute' },
    })),
    SECURITY_APP_COMPUTE_LISTENER: '1', SECURITY_APP_COMPUTE_PAIRING_ENABLED: '1', APP_COMPUTE_AUDIENCE: audience,
    APP_COMPUTE_CERT_FILE: await file('server.crt', serverLeaf.cert),
    APP_COMPUTE_KEY_FILE: await file('server.key', serverLeaf.key), APP_COMPUTE_CA_FILE: ca,
  }
  const listener = (await createAppComputeListener(db, {} as ComputeModule, () => false, env))!
  listener.server.listen(suiteCheckout ? 5444 : 0, '127.0.0.1')
  await once(listener.server, 'listening')
  let serviceId: string | undefined
  t.after(async () => {
    listener.stopReload()
    await Promise.all([listener.server, broker].map(server => new Promise<void>(resolve => server.close(() => resolve()))))
    await db.appComputeArtifactGrant.deleteMany({ where: { ownerId: owner } })
    await db.inferenceJob.deleteMany({ where: { ownerId: owner } })
    if (serviceId) {
      await db.appComputePairing.delete({ where: { serviceId } })
      await db.serviceCredential.deleteMany({ where: { serviceId } })
      await db.serviceCertificate.deleteMany({ where: { serviceId } })
      await db.serviceIdentity.delete({ where: { id: serviceId } })
    }
    await db.securityInstallation.deleteMany({ where: { id: install.id } })
    await db.computeNode.deleteMany({ where: { id: node } })
    await db.user.deleteMany({ where: { id: owner } })
    await db.$disconnect()
    await rm(directory, { recursive: true, force: true })
  })
  await db.securityInstallation.create({ data: { ...install, computeSource: 'MANAGED' } })
  await db.user.create({ data: { id: owner, email: owner + '@example.test', passwordHash: 'synthetic' } })
  const model = { nodeId: node, name: 'fixture-vision', digest: 'sha256:' + digest('vision') }
  await db.computeNode.create({ data: { id: node, name: 'Fixture', ollamaUrl: 'https://inventory.example.test',
    inferenceUrl: 'https://inference.example.test', inferenceEnabled: true, inferenceModels: [{ name: model.name, digest: model.digest, kinds: ['VISION'],
      memoryMiB: 2048, maxContext: 8192, maxOutput: 2048, vision: 'ollama-vision-v1' }] } })
  const suite = suiteCheckout && await (async () => {
    const config = {
      DATABASE_URL: url!, NODE_ENV: 'test', ENV_FILE: join(directory, 'missing.env'),
      S3_ENDPOINT: 'https://storage.example.test', S3_BUCKET: 'synthetic', S3_FORCE_PATH_STYLE: 'true',
      S3_ACCESS_KEY_ID: 'synthetic', S3_SECRET_ACCESS_KEY: 'synthetic', SERVICE_API_AUDIENCE: 'urn:fixture:design',
      HARNESS_COMPUTE_URL: 'https://127.0.0.1:5444', HARNESS_COMPUTE_AUDIENCE: audience, HARNESS_COMPUTE_CA_FILE: ca,
      HARNESS_COMPUTE_BOOTSTRAP_CERT_FILE: await file('suite.crt', bootstrap.cert),
      HARNESS_COMPUTE_BOOTSTRAP_KEY_FILE: await file('suite.key', bootstrap.key),
      HARNESS_COMPUTE_VAULT_KEY_FILE: await file('suite-vault', randomBytes(32).toString('hex')),
    }
    const previous = Object.entries(config).map(([key]) => [key, process.env[key]] as const)
    const importSuite = (name: string) => import(pathToFileURL(join(suiteCheckout, 'backend/src/integrations', name)).href)
    Object.assign(process.env, config)
    try {
      const { callCompute } = await importSuite('compute-transport.ts')
      const { proofBytes } = await importSuite('pairing-contract.ts')
      t.diagnostic('Design Suite production transport and pairing proof exercised against the Harness listener')
      return { callCompute, proofBytes }
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })()
  type Client = { cert: string | Buffer; key: string | Buffer; token?: string }
  const call = async (path: string, expected: number, identity: Client = bootstrap, body?: object | Buffer,
    method: 'GET' | 'POST' | 'PUT' = body === undefined ? 'GET' : 'POST',
    hash?: string) => {
    if (suite && expected < 300) {
      return suite.callCompute({ certificate: identity.cert.toString(), key: identity.key.toString(), token: identity.token },
        path, method, z.unknown(), body, hash)
    }
    const bytes = Buffer.isBuffer(body) ? body : body === undefined ? undefined : JSON.stringify(body)
    const { response } = await tlsRequest(port(listener.server), root + path, pki.ca, {
      method, cert: identity.cert, key: identity.key, body: bytes,
      headers: { ...(identity.token ? { Authorization: 'Bearer ' + identity.token } : {}),
        ...(bytes !== undefined ? { 'Content-Type': hash ? 'image/png' : 'application/json', 'Content-Length': Buffer.byteLength(bytes) } : {}),
        ...(hash ? { 'X-Content-Sha256': hash } : {}) },
    })
    const content = await response.json()
    assert.equal(response.status, expected, JSON.stringify(content?.error))
    return content
  }
  const discovery = await call('/pairing/discovery', 200)
  assert.deepEqual(discovery, { version: 1, audience, purpose: 'design-library-compute', artifactGrants: 1,
    scopes: ['design-library-tagging', 'design-library-embedding'] })

  async function begin(identity: Client, previousPairingId: string | null, label: string) {
    const keyPath = join(directory, label + '.key')
    const csr = execFileSync('openssl', ['req', '-new', '-newkey', 'ed25519', '-noenc', '-subj', '/CN=Fixture',
      '-keyout', keyPath], { stdio: ['ignore', 'pipe', 'ignore'] }).toString()
    const key = await readFile(keyPath)
    const code = randomBytes(32).toString('base64url')
    const input = { version: 1 as const, tenantId: tenant, subject, projectIds: [project], scopes: ['design-library-tagging'],
      peer: 'urn:fixture:design', csr, codeHash: digest(code), purpose: 'design-library-compute' as const, audience, previousPairingId }
    if (!previousPairingId) await call('/pairing/begin', 403, outsider, input)
    const challenge = await call('/pairing/begin', 200, identity, input)
    serviceId ??= challenge.pairingId
    assert.deepEqual(challenge, await call('/pairing/begin', 200, identity, input))
    assert.equal(challenge.pairingId, serviceId)
    const transcript = suite ? suite.proofBytes(input, challenge, { subject, previousPairingId }) :
      Buffer.from(JSON.stringify(['harness-pairing/v1', input.purpose, input.peer, audience, tenant,
        challenge.pairingId, challenge.exchangeId, challenge.nonce, challenge.fingerprint, challenge.expiresAt, input.codeHash,
        input.scopes, input.projectIds, null, subject, previousPairingId]))
    const proof = sign(null, transcript, key).toString('base64url')
    const exchange = { version: 1, exchangeId: challenge.exchangeId, code, proof }
    return { key, exchange }
  }
  const first = await begin(bootstrap, null, 'first')
  assert.equal((await call('/pairing/exchange', 200, bootstrap, first.exchange)).status, 'PENDING')
  await call('/pairing/exchange', 403, bootstrap, { ...first.exchange, code: randomBytes(32).toString('base64url') })
  await approveComputePairing(db, serviceId!, { revision: 1, confirm: true, fingerprint: certFingerprint(new X509Certificate(bootstrap.leaf)),
    ownerId: owner, model, contextTokens: 4096, outputTokens: 1024 }, owner, env)
  const credential = await call('/pairing/exchange', 200, bootstrap, first.exchange)
  assert.equal(credential.status, 'READY')
  assert.equal((await call('/pairing/exchange', 200, bootstrap, first.exchange)).token, credential.token)
  assert.equal(issues, 1)
  const current = { cert: credential.certificate, key: first.key, token: credential.token }
  await call('/capabilities', 403, { ...bootstrap, token: credential.token })
  assert.deepEqual((await call('/capabilities', 200, current)).available, ['ollama-vision-v1'])
  await call('/pairing/exchange', 409, bootstrap, first.exchange)

  const image = png()
  const hash = digest(image)
  const binding = { version: 1, id: run, audience, clientId: serviceId, tenant, subject, project, assetId, assetRevision: 7,
    assetHash: digest('synthetic source'), purpose: 'design-library-tagging', sha256: hash, mimeType: 'image/png',
    bytes: image.length, dataPolicy: 'LOCAL_ONLY' }
  const expiresAt = new Date(Date.now() + 100_000).toISOString()
  const grantPath = '/artifact-grants/' + run
  await call(grantPath, 403, current, { ...binding, subject: randomUUID(), expiresAt }, 'PUT')
  await call(grantPath, 403, current, { ...binding, project: randomUUID(), expiresAt }, 'PUT')
  const grant = await call(grantPath, 200, current, { ...binding, expiresAt }, 'PUT')
  assert.equal(grant.bindingHash, digest(JSON.stringify(binding)))
  await call(grantPath, 409, current, { ...binding, assetId: randomUUID(), expiresAt }, 'PUT')
  await call('/artifact-grants/' + run, 410, current, { ...binding, expiresAt: '2020-01-01T00:00:00.000Z' }, 'PUT')
  await call('/assets/' + run, 400, current, image, 'PUT', digest('wrong'))
  await call('/assets/' + run, 201, current, image, 'PUT', hash)
  const ref = { id: run, revision: 1, sha256: hash }
  const jobBody = { contract: 'ollama-vision-v1', purpose: binding.purpose, project, tenant, subject, item: run, image: ref }
  const job = await call('/jobs', 202, current, jobBody)
  assert.equal((await call('/jobs', 202, current, jobBody)).id, job.id)
  assert.equal((await call(grantPath, 200, current)).jobId, job.id)
  assert.deepEqual(await readAppImage(db, job.id, owner, ref as { id: string; revision: 1; sha256: string }), image)

  const second = await begin(current, credential.pairingId, 'second')
  const rotated = await call('/pairing/exchange', 200, current, second.exchange)
  const next = { cert: rotated.certificate, key: second.key, token: rotated.token }
  assert.equal(rotated.generation, credential.generation + 1)
  assert.equal(rotated.serviceId, credential.serviceId)
  await call('/jobs/' + job.id, 403, next)
  await call('/capabilities', 200, next)
  await call('/jobs/' + job.id, 200, current)
  await call('/jobs/' + job.id, 200, next)
  await call(grantPath + '/close', 200, next, { version: 1 })
  await call(grantPath + '/close', 200, next, { version: 1 })
  await call(grantPath, 410, next)
  await call('/jobs/' + job.id, 410, next)
  assert.equal((await db.appComputeArtifactGrant.findUniqueOrThrow({ where: { id: run } })).payload, null)
  await call('/pairing/revoke', 200, next, { version: 1, pairingId: credential.pairingId })
  await call('/capabilities', 403, next)
})
