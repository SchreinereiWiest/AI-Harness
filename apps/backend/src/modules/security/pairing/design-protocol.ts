import { createPrivateKey, createPublicKey, randomBytes, sign } from 'node:crypto'
import { z } from 'zod'
import { ApiError } from '../../../http/errors.js'
import { digest } from '../pki.js'

export const designIdentifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,159}$/)
export const designScopes = z.enum(['integration.capabilities', 'integration.connection.verify', 'library.read.metadata', 'library.search',
  'tags.draft', 'import.draft', 'integration.run.cancel'])
export const designFingerprint = z.string().regex(/^[a-f0-9]{64}$/)
const code = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
export const designChallenge = z.strictObject({
  version: z.literal(1), exchangeId: z.uuid(), pairingId: z.uuid(), nonce: code,
  fingerprint: designFingerprint, expiresAt: z.iso.datetime(),
})
export const designDiscovery = z.strictObject({
  version: z.literal(1), audience: designIdentifier, purpose: z.literal('design-service-api'), status: z.literal('READY'),
})
export const designReceipt = z.discriminatedUnion('status', [
  z.strictObject({ version: z.literal(1), status: z.literal('PENDING') }),
  z.strictObject({ version: z.literal(1), status: z.literal('READY'), pairingId: z.uuid(), serviceId: z.uuid(),
    tokenId: z.uuid(), generation: z.number().int().positive(), scopes: z.array(designScopes).max(designScopes.options.length),
    token: z.string().regex(/^mds1\.[0-9a-f-]{36}\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/),
    certificate: z.string().max(12000), expiresAt: z.iso.datetime(), serviceGrantVersion: z.number().int().positive(),
    tokenGrantVersion: z.number().int().positive(), policyVersion: z.literal(1) }),
])
export const designAccount = z.strictObject({
  issuer: designIdentifier, audience: designIdentifier, tenant: z.uuid(), service: z.uuid(), token: z.uuid(),
  serviceGrantVersion: z.number().int().positive(), tokenGrantVersion: z.number().int().positive(),
  verificationSubject: designIdentifier, pairingId: z.uuid(), generation: z.number().int().positive(),
  scopes: z.array(designScopes).max(designScopes.options.length), requestedScopes: z.array(designScopes).max(designScopes.options.length), projectIds: z.array(z.uuid()).max(25),
})
export type DesignAccount = z.infer<typeof designAccount>
export const designPending = z.strictObject({
  key: z.string().max(240), csr: z.string().max(4096), code, audience: designIdentifier,
  verificationSubject: designIdentifier, scopes: z.array(designScopes).max(designScopes.options.length), projectIds: z.array(z.uuid()).max(25),
  challenge: designChallenge.optional(),
})

export const designCapabilities = z.strictObject({
  version: z.literal('1.0'), policyVersion: z.literal(1), mode: z.literal('DELEGATED'),
  capabilities: z.array(z.strictObject({ id: designScopes, method: z.enum(['GET', 'POST']), path: z.string(),
    dataClass: z.literal('INTERNAL'), scope: designScopes })).max(designScopes.options.length),
})
export const designPaths = {
  'integration.capabilities': '/capabilities',
  'integration.connection.verify': '/connection/verify',
  'library.read.metadata': '/library/images',
  'library.search': '/library/search',
  'tags.draft': '/drafts/tags',
  'import.draft': '/drafts/import',
  'integration.run.cancel': '/runs/cancel',
} as const

export function designProofBytes(input: {
  peer: string; audience: string; tenantId: string; codeHash: string;
  scopes: string[]; projectIds: string[]; delegationKey: string
}, challenge: z.infer<typeof designChallenge>) {
  return Buffer.from(JSON.stringify(['harness-pairing/v1', 'design-service-api', input.peer, input.audience, input.tenantId,
    challenge.pairingId, challenge.exchangeId, challenge.nonce, challenge.fingerprint, challenge.expiresAt,
    input.codeHash, [...input.scopes].sort(), [...input.projectIds].sort(), input.delegationKey]))
}

export function designDelegation(config: DesignAccount, key: string, subject: string, run: string, step: string,
  operation: keyof typeof designPaths, body: string) {
  const identity = createPrivateKey(key)
  const kid = digest(createPublicKey(identity).export({ type: 'spki', format: 'der' }))
  const now = Math.floor(Date.now() / 1000)
  const proof = [
    { alg: 'EdDSA', typ: 'mds-delegation+jwt', kid },
    { iss: config.issuer, aud: config.audience, sub: subject, tenant: config.tenant, service: config.service, token: config.token,
      run, step, operation, bodyHash: digest(body), serviceGrantVersion: config.serviceGrantVersion,
      tokenGrantVersion: config.tokenGrantVersion, policyVersion: 1, iat: now, nbf: now, exp: now + 30,
      jti: randomBytes(18).toString('base64url') },
  ].map(part => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.')
  return proof + '.' + sign(null, Buffer.from(proof), identity).toString('base64url')
}

export const designMismatch = () => new ApiError(502, 'DESIGN_PAIRING_CONTRACT', 'Design Suite returned an incompatible pairing response.')
