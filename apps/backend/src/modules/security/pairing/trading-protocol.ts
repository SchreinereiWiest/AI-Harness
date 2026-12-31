import { createPrivateKey, createPublicKey, randomUUID, sign } from 'node:crypto'
import { z } from 'zod'
import { ApiError } from '../../../http/errors.js'
import { digest } from '../pki.js'

export const tradingRoot = '/api/service/v1'
const uuid = z.uuid()
const hex = z.string().regex(/^[a-f0-9]{64}$/)
const secret = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
export const tradingAudience = z.string().regex(/^urn:tradingcockpit:[a-f0-9-]{36}$/)
export const tradingScopes = z.enum(['watchlist.read', 'market.reference.read', 'portfolio.read', 'research.read'])
export const tradingChallenge = z.strictObject({
  version: z.literal('1'), pairingId: uuid, accountId: uuid, challenge: secret,
  audience: tradingAudience, keyId: hex, expiresAt: z.iso.datetime(),
})
export const tradingCredential = z.strictObject({
  id: uuid, version: z.number().int().positive(), certificateFingerprint: hex, expiresAt: z.iso.datetime(), confirmBy: z.iso.datetime().nullable(),
})
export const tradingExchange = z.strictObject({
  version: z.literal('1'), audience: tradingAudience, profile: z.literal('trading'), grantVersion: z.literal(1),
  pairingId: uuid, accountId: uuid, tenantId: uuid, instanceId: uuid, scopes: z.array(tradingScopes).min(1).max(4),
  credential: tradingCredential, token: secret,
})
export const tradingRotation = tradingExchange.pick({ version: true, credential: true, token: true })
export const tradingAccount = tradingExchange.pick({ audience: true, accountId: true, pairingId: true, tenantId: true,
  instanceId: true, scopes: true }).extend({ credential: tradingCredential })
export type TradingAccount = z.infer<typeof tradingAccount>
type Identity = Pick<TradingAccount, 'audience' | 'accountId' | 'pairingId' | 'tenantId' | 'instanceId'>
export const tradingInvitation = z.strictObject({
  audience: tradingAudience, pairingId: uuid, accountId: uuid,
  scopes: z.array(tradingScopes).min(1).max(4).refine(values => new Set(values).size === values.length), code: secret,
})

export function tradingProof(pem: string, identity: Identity, proof: { nonce: string } | {
  account: TradingAccount; run: string; step: string; operation: string;
  purpose: 'trading-research' | 'connection-test' | 'credential-rotation'; method: 'GET' | 'POST'; path: string; body?: string
}) {
  const key = createPrivateKey(pem)
  const kid = digest(createPublicKey(key).export({ type: 'spki', format: 'der' }))
  const now = Math.floor(Date.now() / 1000)
  const header = { alg: 'EdDSA', typ: 'nonce' in proof ? 'tc-pairing+jwt' : 'tc-delegation+jwt', kid }
  const context = {
    iss: identity.instanceId, aud: identity.audience, sub: identity.accountId, tenant: identity.tenantId, service: identity.pairingId,
    profile: 'trading', policyVersion: 1, iat: now, nbf: now, exp: now + 30, jti: randomUUID(),
  }
  const payload = 'nonce' in proof ? { ...context, nonce: proof.nonce } : {
    ...context, token: proof.account.credential.id, tokenGrantVersion: proof.account.credential.version, serviceGrantVersion: 1,
    run: proof.run, step: proof.step, operation: proof.operation, purpose: proof.purpose,
    method: proof.method, target: proof.path, bodyHash: digest(proof.body ?? ''),
  }
  const data = [header, payload].map(part => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.')
  return data + '.' + sign(null, Buffer.from(data), key).toString('base64url')
}

export const tradingMismatch = () => new ApiError(502, 'TRADING_CONTRACT', 'TradingCockpit returned an incompatible service response.')
