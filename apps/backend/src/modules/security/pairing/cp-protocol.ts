import { createPrivateKey, createPublicKey, randomBytes, sign, X509Certificate } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { z } from 'zod'
import { ApiError } from '../../../http/errors.js'
import { certFingerprint, digest } from '../pki.js'
import { pairingTransport, type PairingTarget, type Tls } from './transport.js'

export const cpCode = /^cpp1\.([0-9a-f-]{36})\.([0-9a-f-]{36})\.[A-Za-z0-9_-]{43}$/
const pairingPath = '/api/pairing/v1'
const proofHeader = 'X-CP-Pairing-Proof'
const status = z.enum(['claimed', 'approved', 'provisioned', 'active', 'rotation-pending', 'revoked'])
export const cpStatus = z.object({
  version: z.literal('1'), pairingId: z.uuid(), status, revision: z.number().int().positive(),
})
const bearer = /^cp1\.([0-9a-f-]{36})\.([0-9a-f-]{36})\.[A-Za-z0-9_-]{43}$/
export const cpReceipt = cpStatus.extend({
  policyVersion: z.literal(3), target: z.literal('harness'), instanceId: z.uuid(), tenantId: z.uuid(),
  audience: z.string().min(1).max(250), issuer: z.string().min(1).max(250),
  serviceId: z.uuid(), tokenId: z.uuid(), serviceGrantVersion: z.number().int().positive(),
  tokenGrantVersion: z.number().int().positive(), expiresAt: z.iso.datetime(), scopes: z.array(z.string().max(80)).min(1).max(128),
  secret: z.string().regex(bearer).optional(),
  verifiedAt: z.iso.datetime().optional(), verifyBy: z.iso.datetime().optional(),
})
const discovery = z.object({
  version: z.literal('1'), profile: z.literal('cp-online-enrollment-v1'), target: z.literal('harness'),
  purpose: z.literal('carpenters-service-api'), status: z.literal('available'), tlsClientIssuer: z.literal('external'),
  instanceId: z.uuid(), audience: z.string().min(1).max(250),
})
export type CpReceipt = z.infer<typeof cpReceipt>
type Operation = 'claim' | 'status' | 'exchange' | 'reissue' | 'verify' | 'rotate' | 'recover' | 'revoke'
type Identity = { tenant: string; pairing: string; instance: string; aud: string }

export const cpMismatch = () => new ApiError(502, 'CP_PAIRING_CONTRACT', 'Carpenters returned an incompatible pairing response.')

export function cpProof(privateKeyPem: string, identity: Identity, operation: Operation, body: string,
  fingerprint: string, now = Math.floor(Date.now() / 1000), nonce = randomBytes(18).toString('base64url')) {
  const key = createPrivateKey(privateKeyPem)
  const kid = digest(createPublicKey(key).export({ type: 'spki', format: 'der' }))
  const proof = [
    { alg: 'EdDSA', typ: 'cp-pairing+jwt', kid },
    { version: '1', ...identity, operation, bodyHash: digest(body), fingerprint, iat: now, exp: now + 30, jti: nonce },
  ].map(part => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.')
  return proof + '.' + sign(null, Buffer.from(proof), key).toString('base64url')
}

export function pairedCpClient(target: PairingTarget, ca: string, identity: Identity,
  key: string, resolve = lookup) {
  const send = pairingTransport(target, ca, resolve)

  return {
    async discover(tls: Tls) {
      const result = await send(pairingPath + '/discovery', tls)
      const parsed = discovery.safeParse(result.body)
      if (result.status !== 200 || !parsed.success || parsed.data.instanceId !== identity.instance ||
          parsed.data.audience !== identity.aud) throw cpMismatch()
    },
    async operation<S extends z.ZodType>(operation: Operation, tls: Tls, expected: number, schema: S,
      input: object = {}, token?: string, acceptedErrors: readonly number[] = []): Promise<z.infer<S> | null> {
      const body = JSON.stringify(input)
      const proof = cpProof(key, identity, operation, body, certFingerprint(new X509Certificate(tls.certificate)))
      const result = await send(pairingPath + '/pairings/' + identity.tenant + '/' + identity.pairing + '/' + operation, tls, body, { [proofHeader]: proof, ...(token ? { Authorization: 'Bearer ' + token } : {}) })
      if (acceptedErrors.includes(result.status)) return null
      if (result.status === 401 || result.status === 403) throw new ApiError(403, 'CP_PAIRING_DENIED', 'Carpenters rejected this pairing request.')
      if (result.status === 409) throw new ApiError(409, 'CP_PAIRING_STATE', 'Carpenters rejected the current pairing state.')
      if (result.status === 429 || result.status >= 500) throw new ApiError(503, 'CP_PAIRING_UNAVAILABLE', 'Carpenters could not process the pairing request.')
      const parsed = schema.safeParse(result.body)
      if (result.status !== expected || !parsed.success ||
          (parsed.data as { pairingId?: string }).pairingId !== identity.pairing) throw cpMismatch()
      return parsed.data
    },
    checkReceipt(receipt: CpReceipt, token = receipt.secret) {
      const parts = bearer.exec(token ?? '')
      if (receipt.instanceId !== identity.instance || receipt.tenantId !== identity.tenant ||
          receipt.audience !== identity.aud || parts?.[1] !== identity.tenant || parts[2] !== receipt.tokenId ||
          Date.parse(receipt.expiresAt) <= Date.now()) throw cpMismatch()
    },
  }
}
