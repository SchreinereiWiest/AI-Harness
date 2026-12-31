import { execFile } from 'node:child_process'
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import type { Database } from '../../../db/client.js'
import { ApiError } from '../../../http/errors.js'
import { audit, conflict, unavailable } from '../bootstrap.js'
import { tlsClientBundle, vault } from '../credentials.js'
import { certFingerprint, digest } from '../pki.js'
import { securityZones } from '../zones.js'
import { withPairingIdentity } from './identity.js'
import { designChallenge, designDiscovery, designIdentifier, designMismatch, designPending, designProofBytes,
  designReceipt, designScopes } from './design-protocol.js'
import { pairingTransport } from './transport.js'

const exec = promisify(execFile)
const credentialKind = 'DESIGN_PAIRING'
const role = 'DESIGN_APP_CLIENT'
const base = '/api/service/v1/pairing/'
const freshKey = () => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

export const designPairingInput = z.strictObject({
  revision: z.number().int().positive(),
  invitation: z.strictObject({
    audience: designIdentifier, verificationSubject: designIdentifier,
    scopes: z.array(designScopes).min(2).max(designScopes.options.length).refine(values => new Set(values).size === values.length &&
      values.includes('integration.capabilities') && values.includes('integration.connection.verify')),
    projectIds: z.array(z.uuid()).max(25).refine(values => new Set(values).size === values.length),
  }).optional(),
})

async function newPending(invitation: NonNullable<z.infer<typeof designPairingInput>['invitation']>) {
  const key = freshKey()
  const staging = await mkdtemp(join(tmpdir(), 'harness-design-csr-'))
  try {
    const file = join(staging, 'key.pem')
    await writeFile(file, key, { mode: 0o600 })
    const { stdout } = await exec('openssl', ['req', '-new', '-key', file, '-subj', '/CN=harness-design-client'],
      { timeout: 3000, maxBuffer: 8000 })
    return { ...invitation, key, csr: stdout, code: randomBytes(32).toString('base64url') }
  } finally { await rm(staging, { recursive: true, force: true }) }
}

export function pairDesign(db: Database, id: string, input: z.infer<typeof designPairingInput>, env = process.env, actor?: string, rotate = false) {
  if (env.SECURITY_DESIGN_PAIRING_ENABLED !== '1') throw unavailable()
  return withPairingIdentity(db, id, 'APP_DESIGN', env, async (tx, row, config) => {
    if (rotate ? row.state !== 'ACTIVE' || !config.design : row.state !== 'PENDING' || config.design) throw conflict()
    const store = vault(tx, env)
    const versions = await tx.serviceCredential.findMany({ where: { serviceId: id } })
    const credential = (kind: typeof versions[number]['kind']) => versions.find(entry => entry.kind === kind)
    const valid = (value: ReturnType<typeof credential>) =>
      value && !value.revokedAt && (!value.expiresAt || value.expiresAt > new Date())
    const staged = credential(credentialKind)
    const currentTls = credential('TLS_CLIENT_KEY')
    const latest = await tx.serviceCertificate.findFirst({ where: { serviceId: id, role, state: 'CURRENT' } })
    if (rotate && !valid(staged) && (!latest || latest.expiresAt.getTime() > Date.now() + 8 * 3_600_000)) throw conflict()
    if (!rotate && (valid(currentTls) || valid(credential('APP_BEARER')))) throw conflict()
    const { url, address } = securityZones(env).endpoint(row.zone, row.kind, row.endpoint!)
    const kinds: Array<typeof versions[number]['kind']> = ['CA_TRUST']
    if (valid(credential('DELEGATION_KEY'))) kinds.push('DELEGATION_KEY')
    if (rotate) kinds.push('APP_BEARER', 'TLS_CLIENT_KEY')
    if (valid(staged)) kinds.push(credentialKind)
    const values = await store.material(id, row.revision, kinds, true)
    const key = values.get('DELEGATION_KEY') ?? freshKey()
    const delegation = createPublicKey(createPrivateKey(key)).export({ type: 'spki', format: 'pem' }).toString()
    const send = pairingTransport({ url, address: ip => address(ip) &&
      (!config.pinnedAddresses?.length || config.pinnedAddresses.includes(ip)) }, values.get('CA_TRUST')!)
    let tls
    if (rotate) tls = tlsClientBundle.parse(JSON.parse(values.get('TLS_CLIENT_KEY')!))
    else {
      if (!env.SECURITY_DESIGN_BOOTSTRAP_CERT_FILE || !env.SECURITY_DESIGN_BOOTSTRAP_KEY_FILE) throw unavailable()
      tls = { certificate: readFileSync(env.SECURITY_DESIGN_BOOTSTRAP_CERT_FILE, 'utf8'),
        key: readFileSync(env.SECURITY_DESIGN_BOOTSTRAP_KEY_FILE, 'utf8') }
    }
    const token = values.get('APP_BEARER')
    const headers = token ? { Authorization: 'Bearer ' + token } : undefined
    const checked = async <S extends z.ZodType>(path: string, schema: S, body?: object): Promise<z.infer<S>> => {
      const response = await send(base + path, tls, body === undefined ? undefined : JSON.stringify(body), headers)
      if (response.status === 401 || response.status === 403) throw new ApiError(403, 'DESIGN_PAIRING_DENIED', 'Design Suite rejected this pairing request.')
      if (response.status === 429 || response.status >= 500) throw new ApiError(503, 'DESIGN_PAIRING_UNAVAILABLE', 'The Design Suite listener is unavailable.')
      if (response.status === 409) throw new ApiError(409, 'DESIGN_PAIRING_STATE', 'Design Suite rejected the current pairing state.')
      const result = schema.safeParse(response.body)
      if (response.status !== 200 || !result.success) throw designMismatch()
      return result.data
    }
    const previous = config.design
    let pending = valid(staged) && designPending.parse(JSON.parse(values.get(credentialKind)!))
    if (pending && input.invitation) throw conflict()
    if (!pending) {
      const invitation = previous ? { audience: previous.audience, verificationSubject: previous.verificationSubject,
        scopes: previous.requestedScopes, projectIds: previous.projectIds } : input.invitation
      if (!invitation) return { state: 'invitation-required' as const }
      const discovery = await checked('discovery', designDiscovery)
      if (discovery.audience !== invitation.audience) throw designMismatch()
      pending = await newPending(invitation)
      if (!values.has('DELEGATION_KEY')) await store.write(row, { kind: 'DELEGATION_KEY', value: key,
        revision: credential('DELEGATION_KEY')?.revision ?? 0 }, actor)
      await store.write(row, { kind: credentialKind, revision: staged?.revision ?? 0,
        value: JSON.stringify(pending), expiresAt: new Date(Date.now() + 10 * 60000).toISOString() }, actor)
      await tx.serviceIdentity.update({ where: { id }, data: { testStatus: rotate ? row.testStatus : 'DESIGN_PREPARED' } })
      await audit(tx, 'DESIGN_PAIRING_PREPARED', id, row.revision, actor)
      return { state: 'prepared' as const }
    }
    const body = { version: 1, tenantId: row.tenant, peer: row.id, audience: pending.audience,
      purpose: 'design-service-api', csr: pending.csr, codeHash: digest(pending.code),
      scopes: pending.scopes, projectIds: pending.projectIds, delegationKey: delegation }
    const publicDer = createPublicKey(pending.key).export({ type: 'spki', format: 'der' })
    let challenge = pending.challenge
    if (!challenge) {
      challenge = await checked('begin', designChallenge, body)
      if (challenge.fingerprint !== digest(publicDer) || (previous && challenge.pairingId !== previous.pairingId) ||
          Date.parse(challenge.expiresAt) <= Date.now() || Date.parse(challenge.expiresAt) > Date.now() + 605_000) throw designMismatch()
      await store.write(row, { kind: credentialKind, revision: staged!.revision,
        value: JSON.stringify({ ...pending, challenge }), expiresAt: challenge.expiresAt }, actor)
      await audit(tx, 'DESIGN_PAIRING_REQUESTED', id, row.revision, actor)
      return { state: 'requested' as const, pairingId: challenge.pairingId, fingerprint: challenge.fingerprint }
    }
    const proof = designProofBytes(body, challenge)
    const receipt = await checked('exchange', designReceipt, { version: 1, exchangeId: challenge.exchangeId, code: pending.code,
      proof: sign(null, proof, pending.key).toString('base64url'), delegationProof: sign(null, proof, key).toString('base64url') })
    if (receipt.status === 'PENDING') return { state: 'requested' as const, pairingId: challenge.pairingId, fingerprint: challenge.fingerprint }
    const leaf = new X509Certificate(receipt.certificate)
    const [prefix, tenant, tokenId] = receipt.token.split('.')
    const expiresAt = new Date(receipt.expiresAt)
    if (prefix !== 'mds1' || tenant !== row.tenant || tokenId !== receipt.tokenId || receipt.pairingId !== challenge.pairingId ||
        (previous && (receipt.generation <= previous.generation || receipt.serviceId !== previous.service)) ||
        !receipt.scopes.every(scope => pending.scopes.includes(scope) && (!previous || previous.scopes.includes(scope))) ||
        leaf.ca || !leaf.publicKey.export({ type: 'spki', format: 'der' }).equals(publicDer) ||
        leaf.subjectAltName !== 'URI:urn:mds:service:' + receipt.serviceId || leaf.validFromDate > new Date() ||
        expiresAt > leaf.validToDate || expiresAt <= new Date() || !leaf.keyUsage?.includes('1.3.6.1.5.5.7.3.2')) throw designMismatch()
    const fingerprint = certFingerprint(leaf)
    for (const [kind, value] of [['TLS_CLIENT_KEY', JSON.stringify({ key: pending.key, certificate: receipt.certificate })],
      ['APP_BEARER', receipt.token]] as const) {
      await store.write(row, { kind, revision: credential(kind)?.revision ?? 0, value, expiresAt: receipt.expiresAt }, actor)
    }
    await store.revoke(id, staged!.id, staged!.revision, actor)
    if (latest) await tx.serviceCertificate.update({ where: { fingerprint: latest.fingerprint }, data: {
      state: 'PREVIOUS', retireAt: new Date(Math.min(+latest.expiresAt, Date.now() + 900_000)),
    } })
    await tx.serviceCertificate.create({ data: { serviceId: id, epoch: row.epoch, role, state: 'CURRENT',
      fingerprint, issuer: leaf.issuer, serial: leaf.serialNumber, name: leaf.subjectAltName!, certificate: receipt.certificate,
      validFrom: leaf.validFromDate, expiresAt } })
    const design = { issuer: row.id, audience: pending.audience, tenant, service: receipt.serviceId, token: tokenId,
      serviceGrantVersion: receipt.serviceGrantVersion, tokenGrantVersion: receipt.tokenGrantVersion,
      pairingId: receipt.pairingId, generation: receipt.generation, verificationSubject: pending.verificationSubject,
      scopes: receipt.scopes, requestedScopes: pending.scopes, projectIds: pending.projectIds }
    await tx.serviceIdentity.update({ where: { id }, data: { config: { ...config, design }, revision: { increment: 1 },
      testStatus: rotate ? row.testStatus : 'DESIGN_PAIRED', testedRevision: rotate && row.testedRevision === row.revision ? row.revision + 1 : null } })
    await audit(tx, rotate ? 'DESIGN_ROTATION_COMPLETED' : 'DESIGN_PAIRED', id, row.revision + 1, actor)
    return { state: 'paired' as const, fingerprint, expiresAt, role }
  }, input.revision)
}
