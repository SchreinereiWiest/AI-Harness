import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { ServiceIdentity } from '../../../../generated/prisma/client.js'
import { storedAppConfig } from '../../integrations/deployment.js'
import { audit } from '../bootstrap.js'
import { tlsClientBundle, vault } from '../credentials.js'
import { securityZones } from '../zones.js'
import { cpSession } from './carpenters.js'
import { cpStatus } from './cp-protocol.js'
import type { Tx } from './identity.js'
import { tradingProof, tradingRoot } from './trading-protocol.js'
import { pairingTransport } from './transport.js'

const designRevocation = z.strictObject({ version: z.literal(1), status: z.literal('REVOKED') })

export async function requestProviderRevocation(tx: Tx, row: ServiceIdentity, env: NodeJS.ProcessEnv, actor: string) {
  const config = storedAppConfig.safeParse(row.config).data
  if (!row.endpoint || !config || !(config.cpPairing || config.design || config.trading)) return
  let confirmed = false
  try {
    const secrets = await vault(tx, env).material(row.id, row.revision, ['CA_TRUST', 'TLS_CLIENT_KEY', 'APP_BEARER',
      ...(config.cpPairing ? ['CP_PAIRING_PROOF' as const] : config.trading ? ['DELEGATION_KEY' as const] : [])],
    true, row.state === 'DRAINING')
    const tls = tlsClientBundle.parse(JSON.parse(secrets.get('TLS_CLIENT_KEY')!))
    const token = secrets.get('APP_BEARER')!
    if (config.cpPairing) {
      const client = cpSession(row, config, secrets, env)
      confirmed = (await client.operation('revoke', tls, 200, cpStatus, {}, token))?.status === 'revoked'
    } else {
      const { url, address } = securityZones(env).endpoint(row.zone, row.kind, row.endpoint)
      const send = pairingTransport({ url, address: ip => address(ip) &&
        (!config.pinnedAddresses?.length || config.pinnedAddresses.includes(ip)) }, secrets.get('CA_TRUST')!)
      const headers = { Authorization: 'Bearer ' + token }
      if (config.trading) {
        const path = tradingRoot + '/credentials/revoke'
        const proof = tradingProof(secrets.get('DELEGATION_KEY')!, config.trading, { account: config.trading,
          run: randomUUID(), step: randomUUID(), operation: 'revoke_credential', purpose: 'credential-rotation', method: 'POST', path, body: '{}' })
        confirmed = (await send(path, tls, '{}', { ...headers, 'X-Harness-Delegation': proof })).status === 204
      } else {
        const response = await send('/api/service/v1/pairing/revoke', tls, '{}', headers)
        confirmed = response.status === 200 && designRevocation.safeParse(response.body).success
      }
    }
  } catch {
    // Older partners or disconnected services leave the technical revocation outcome visible to the operator.
  }
  await audit(tx, confirmed ? 'APP_PROVIDER_REVOCATION_CONFIRMED' : 'APP_PROVIDER_REVOCATION_UNCONFIRMED', row.id, row.revision, actor)
  return confirmed
}
