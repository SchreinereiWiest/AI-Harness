import { execFile } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import type { ServiceIdentity } from '../../../../generated/prisma/client.js'
import type { Database } from '../../../db/client.js'
import { storedAppConfig } from '../../integrations/deployment.js'
import { conflict, invalid, securityBootstrap } from '../bootstrap.js'
import { certificateAuthority, type CertificateRole } from '../pki.js'

const exec = promisify(execFile)
export type Tx = Parameters<Parameters<Database['$transaction']>[0]>[0]
type Config = z.infer<typeof storedAppConfig>

export async function newPairingLeaf(id: string, role: Extract<CertificateRole, 'CP_APP_CLIENT' | 'TRADING_APP_CLIENT'>, env: NodeJS.ProcessEnv) {
  const issuer = certificateAuthority(env)
  const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const staging = await mkdtemp(join(tmpdir(), 'harness-cp-csr-'))
  try {
    const file = join(staging, 'key.pem')
    await writeFile(file, key, { mode: 0o600 })
    const { stdout } = await exec('openssl', ['req', '-new', '-key', file, '-subj', '/CN=harness-app-client'],
      { timeout: 3000, maxBuffer: 32000 })
    const issued = await issuer.sign(role, 'app-' + id + '.' + issuer.identityDomain, stdout,
      (role === 'CP_APP_CLIENT' ? 'urn:cp-pairing:harness:' : 'urn:harness:instance:') + id)
    return { issued, tls: JSON.stringify({ key, certificate: issued.certificate }) }
  } finally { await rm(staging, { recursive: true, force: true }) }
}

export function withPairingIdentity<T>(db: Database, id: string, kind: 'APP_CP' | 'APP_DESIGN' | 'APP_TRADING', env: NodeJS.ProcessEnv,
  callback: (tx: Tx, row: ServiceIdentity, config: Config) => Promise<T>, revision?: number) {
  return db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "ServiceIdentity" WHERE id = ${id}::uuid FOR UPDATE`
    await securityBootstrap(tx, env).installation()
    const row = await tx.serviceIdentity.findUnique({ where: { id, kind } })
    if (!row?.endpoint || !z.uuid().safeParse(row.tenant).success || (revision !== undefined && row.revision !== revision)) throw conflict()
    const config = storedAppConfig.parse(row.config)
    if (row.kind !== 'APP_' + config.type || !config.clientTls) throw invalid()
    return callback(tx, row, config)
  }, { maxWait: 2000, timeout: 35_000 })
}
