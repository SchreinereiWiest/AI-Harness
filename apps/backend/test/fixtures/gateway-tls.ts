import { execFileSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { request, type RequestOptions } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { TestContext } from 'node:test'
import { TLSSocket } from 'node:tls'

export const callbackHost = 'callback.example.test'

export async function tlsFixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'harness-gateway-tls-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const open = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' })
  open('req', '-new', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-noenc',
    '-subj', '/CN=Harness Fixture Root', '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:1',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-days', '15', '-out', 'root.pem', '-keyout', 'root.key')
  await writeFile(join(dir, 'issuer.ext'), 'basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n')
  open('req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-noenc',
    '-subj', '/CN=Harness Fixture Issuer', '-out', 'issuer.csr', '-keyout', 'issuer.key')
  open('x509', '-req', '-in', 'issuer.csr', '-CA', 'root.pem', '-CAkey', 'root.key', '-set_serial', '1',
    '-extfile', 'issuer.ext', '-days', '10', '-out', 'issuer.pem')
  const issuer = await readFile(join(dir, 'issuer.pem'))
  const ca = await readFile(join(dir, 'root.pem'))

  let number = 1
  async function signCsr(csr: Buffer | string, commonName: string, days: number, purpose: 'serverAuth' | 'clientAuth', san: string) {
    const serial = ++number
    const name = `server-${serial}`
    await writeFile(join(dir, name + '.csr'), csr)
    await writeFile(join(dir, name + '.ext'),
      'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=' + purpose + '\nsubjectAltName=' + san + '\n')
    open('x509', '-req', '-in', name + '.csr', '-CA', 'issuer.pem', '-CAkey', 'issuer.key', '-set_serial', String(serial),
      '-subj', '/CN=' + commonName, '-extfile', name + '.ext', '-days', String(days), '-out', name + '.pem')
    const leaf = await readFile(join(dir, name + '.pem'))
    return { leaf, cert: Buffer.concat([leaf, issuer]), fingerprint: new X509Certificate(leaf).fingerprint256 }
  }
  async function issue(days = 2, purpose: 'serverAuth' | 'clientAuth' = 'serverAuth', san = 'DNS:' + callbackHost) {
    const name = `request-${number + 1}`
    open('req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-noenc',
      '-subj', '/CN=' + callbackHost, '-out', name + '.csr', '-keyout', name + '.key')
    return { ...await signCsr(await readFile(join(dir, name + '.csr')), callbackHost, days, purpose, san),
      key: await readFile(join(dir, name + '.key')) }
  }

  const certFile = join(dir, 'tls.crt')
  const keyFile = join(dir, 'tls.key')
  await symlink('..data/tls.crt', certFile)
  await symlink('..data/tls.key', keyFile)
  let generation = 0
  async function publish(material: { cert?: Buffer; key?: Buffer }) {
    const name = `..generation-${++generation}`
    const folder = join(dir, name)
    await mkdir(folder, { mode: 0o700 })
    if (material.cert) await writeFile(join(folder, 'tls.crt'), material.cert)
    if (material.key) await writeFile(join(folder, 'tls.key'), material.key, { mode: 0o600 })
    await symlink(name, join(dir, '..next'))
    await rename(join(dir, '..next'), join(dir, '..data'))
  }
  return { ca, issuer, certFile, keyFile, issue, publish, signCsr }
}

type Request = RequestOptions & { body?: string | Buffer }
export function tlsRequest(port: number, path: string, ca: Buffer, options: Request = {}) {
  const { body, ...wire } = options
  return new Promise<{ response: Response; fingerprint?: string }>((resolve, reject) => {
    const outgoing = request({ host: '127.0.0.1', port, path, ca, servername: callbackHost,
      agent: false, ...wire }, (response) => {
      const status = response.statusCode!
      const fingerprint = outgoing.socket instanceof TLSSocket
        ? outgoing.socket.getPeerCertificate().fingerprint256 : undefined
      const headers = new Headers()
      for (const [name, value] of Object.entries(response.headers)) {
        if (typeof value === 'string') headers.set(name, value)
      }
      resolve({ response: new Response(status === 204 ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>,
        { status, headers }), fingerprint })
    })
    outgoing.once('error', reject)
    outgoing.setTimeout(15_000, () => outgoing.destroy(new Error('TLS fixture request timed out')))
    outgoing.end(body)
  })
}
