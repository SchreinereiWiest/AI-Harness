import { execFile } from 'node:child_process'
import { createHash, createPublicKey, X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { request } from 'node:https'
import { z } from 'zod'
import { ApiError } from '../../http/errors.js'
import { invalid, protectedConfig } from './bootstrap.js'

export const certFingerprint = (cert: X509Certificate) => cert.fingerprint256.replaceAll(':', '').toLowerCase()
export const digest = (value: string | Buffer) => createHash('sha256').update(value, 'utf8').digest('hex')
const pemPattern = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g
export const csrSchema = z.string().max(8000).regex(/^-----BEGIN CERTIFICATE REQUEST-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE REQUEST-----\r?\n?$/)
export const identityDomain = z.string().max(130).regex(/^[a-z0-9][a-z0-9.-]*\.[a-z][a-z0-9-]+$/)
export const roles = ['NODE_CLIENT', 'GATEWAY_CLIENT', 'NODE_SERVER', 'RELAY_SERVER'] as const
export type CertificateRole = typeof roles[number] | 'APP_CLIENT' | 'CP_APP_CLIENT' | 'TRADING_APP_CLIENT' | 'APP_COMPUTE_CLIENT'
const settings = z.strictObject({
  origin: z.url().refine(value => value.startsWith('https://') && URL.parse(value)?.origin === value),
  mount: z.string().regex(/^[a-z0-9_-]+$/),
  roles: z.strictObject({ NODE_CLIENT: z.string().regex(/^[a-z0-9_-]+$/),
    GATEWAY_CLIENT: z.string().regex(/^[a-z0-9_-]+$/), NODE_SERVER: z.string().regex(/^[a-z0-9_-]+$/),
    RELAY_SERVER: z.string().regex(/^[a-z0-9_-]+$/), APP_CLIENT: z.string().regex(/^[a-z0-9_-]+$/).optional(),
    CP_APP_CLIENT: z.string().regex(/^[a-z0-9_-]+$/).optional(),
    TRADING_APP_CLIENT: z.string().regex(/^[a-z0-9_-]+$/).optional(),
    APP_COMPUTE_CLIENT: z.string().regex(/^[a-z0-9_-]+$/).optional() }),
  identityDomain, appComputeTtlHours: z.number().int().min(48).max(168).default(168), ttlHours: z.number().int().min(1).max(168).default(24),
})
const reply = z.object({ data: z.object({ certificate: z.string().max(10000), ca_chain: z.array(z.string().max(10000)).min(1).max(8) }) })
const issuerUnavailable = () => new ApiError(503, 'CERTIFICATE_ISSUANCE_UNAVAILABLE', 'The certificate issuer is unavailable.')

function openssl(args: string[], input: string) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile('openssl', args, { timeout: 3000, maxBuffer: 32 * 1024 }, (error, stdout, stderr) => {
      const verified = /(?:^|\n)Certificate request self-signature verify OK(?:\r?\n|$)/.test(stdout + '\n' + stderr)
      const publicKey = stdout.match(/-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/)
      if (error || !verified || !publicKey) reject(invalid())
      else resolve(publicKey[0])
    })
    child.stdin!.on('error', () => reject(invalid()))
    child.stdin!.end(input)
  })
}

export async function csrPublicKey(csr: string) {
  if (!csrSchema.safeParse(csr).success) throw invalid()
  return createPublicKey(await openssl(['req', '-verify', '-pubkey', '-noout'], csr))
}

export function certificateAuthority(env = process.env) {
  const config = protectedConfig(env.SECURITY_ISSUER_FILE, settings)
  const roots = readFileSync(env.SECURITY_NODE_CA_FILE!, 'utf8')
  const trust = roots.match(pemPattern)?.map(value => new X509Certificate(value)) ?? []
  if (!trust.length || trust.some(cert => !cert.ca)) throw issuerUnavailable()
  const transportCa = readFileSync(env.SECURITY_ISSUER_CA_FILE!)
  async function sign(role: CertificateRole, name: string, csr: string, uri?: string) {
    const urn = role === 'CP_APP_CLIENT' ? 'urn:cp-pairing:harness:' :
      role === 'TRADING_APP_CLIENT' ? 'urn:harness:instance:' :
      role === 'APP_COMPUTE_CLIENT' ? 'urn:harness:app-compute:' : undefined
    const id = uri && urn && uri.startsWith(urn) ? uri.slice(urn.length) : undefined
    if (urn ? !id || !z.uuid().safeParse(id).success || name !== 'app-' + id + '.' + config.identityDomain
      : uri !== undefined) throw invalid()
    if (!csrSchema.safeParse(csr).success || (role === 'RELAY_SERVER' ? name !== '127.0.0.1' : !identityDomain.safeParse(name).success)) throw invalid()
    const issuerRole = config.roles[role]
    if (!issuerRole) throw issuerUnavailable()
    const pub = await csrPublicKey(csr)
    const ttl = role === 'APP_COMPUTE_CLIENT' ? config.appComputeTtlHours : config.ttlHours
    if (role === 'APP_COMPUTE_CLIENT' ? pub.asymmetricKeyType !== 'ed25519' :
      pub.asymmetricKeyType !== 'ec' || pub.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw invalid()
    const token = readFileSync(env.SECURITY_ISSUER_TOKEN_FILE!, 'utf8').trim()
    if (!/^[\x21-\x7e]{1,2048}$/.test(token)) throw issuerUnavailable()
    const payload = JSON.stringify({ csr, common_name: name, ttl: ttl + 'h',
      ...(uri ? { uri_sans: uri, exclude_cn_from_sans: true } :
        role === 'RELAY_SERVER' ? { ip_sans: name, exclude_cn_from_sans: true } : { alt_names: name }) })
    try {
      const result = await new Promise<z.infer<typeof reply>>((resolve, reject) => {
        const path = '/v1/' + config.mount + '/sign/' + issuerRole
        const outgoing = request(new URL(path, config.origin), {
          ca: transportCa, rejectUnauthorized: true, minVersion: 'TLSv1.2', agent: false, method: 'POST',
          signal: AbortSignal.timeout(7000), headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload) },
        }, async response => {
          try {
            if (response.statusCode !== 200) throw issuerUnavailable()
            let data = ''
            for await (const chunk of response) {
              data += chunk
              if (data.length > 96000) throw issuerUnavailable()
            }
            resolve(reply.parse(JSON.parse(data)))
          } catch { response.destroy(); reject(issuerUnavailable()) }
        })
        outgoing.on('error', reject)
        outgoing.end(payload)
      })
      const leaf = new X509Certificate(result.data.certificate)
      const now = new Date()
      const extendedUsage = role.endsWith('_CLIENT') ? '1.3.6.1.5.5.7.3.2' : '1.3.6.1.5.5.7.3.1'
      const expectedSan = uri ? 'URI:' + uri : role === 'RELAY_SERVER' ? 'IP Address:' + name : 'DNS:' + name
      if (leaf.ca || leaf.subject !== 'CN=' + name || leaf.subjectAltName !== expectedSan ||
          leaf.keyUsage?.length !== 1 || leaf.keyUsage[0] !== extendedUsage || !leaf.publicKey.equals(pub) ||
          leaf.validFromDate > now || leaf.validToDate <= now ||
          leaf.validToDate.getTime() > Date.now() + ttl * 3600000 + 5000) throw issuerUnavailable()

      const chain = [leaf, ...result.data.ca_chain.map(pem => new X509Certificate(pem))]
      const certificates = [leaf]
      for (let i = 0; i < chain.length; i++) {
        const subject = chain[i]!
        if (trust.some(root => root.raw.equals(subject.raw))) break
        const parent = chain[i + 1] ?? trust.find(root => subject.checkIssued(root) && subject.verify(root.publicKey))
        if (!parent?.ca || !subject.checkIssued(parent) || !subject.verify(parent.publicKey) ||
            now < parent.validFromDate || now >= parent.validToDate || leaf.validToDate > parent.validToDate) throw issuerUnavailable()
        if (trust.some(root => root.raw.equals(parent.raw))) break
        if (!chain[i + 1]) throw issuerUnavailable()
        certificates.push(parent)
      }
      return { fingerprint: certFingerprint(leaf), certificate: certificates.map(cert => cert.toString()).join(''),
        name, role, serial: leaf.serialNumber, issuer: leaf.issuer, validFrom: leaf.validFromDate, expiresAt: leaf.validToDate }
    } catch { throw issuerUnavailable() }
  }
  return { sign, roots, identityDomain: config.identityDomain }
}
