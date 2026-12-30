import type { X509Certificate } from 'node:crypto'
import { BlockList, isIP } from 'node:net'
import { z } from 'zod'

export type TargetService = 'ollama' | 'telemetry' | 'inference' | 'hermes' | 'speech' | 'comfy' | 'multimodal'

const ruleSchema = z.strictObject({
  service: z.enum(['ollama', 'telemetry', 'inference', 'hermes', 'speech', 'comfy', 'multimodal']),
  url: z.string().max(512),
  addresses: z.array(z.string()).min(1).max(16),
  tokenEnv: z.string().regex(/^COMPUTE_SECRET_[A-Z0-9_]+$/).optional(),
  ollamaResidency: z.strictObject({
    inventoryUrl: z.string().max(512),
    version: z.string().regex(/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/).max(128),
  }).optional(),
}).refine((rule) => !rule.ollamaResidency || rule.service === 'inference')

function ipType(address: string) {
  return isIP(address) === 6 ? 'ipv6' : 'ipv4'
}

function ipOnly(hostname: string) {
  return hostname.replace(/^\[|\]$/g, '')
}

function ipList(addresses: string[]) {
  const list = new BlockList()
  for (const address of addresses) {
    if (!isIP(address)) throw new Error('Invalid IP address')
    list.addAddress(address, ipType(address))
  }
  return list
}

const forbiddenNetworks = [
  '0.0.0.0/8', '127.0.0.0/8', '169.254.0.0/16', '168.63.129.16/32', '100.100.100.200/32',
  '224.0.0.0/4', '240.0.0.0/4', '::/96', '::ffff:0:0/96', '64:ff9b::/96', '64:ff9b:1::/48',
  'fe80::/10', 'ff00::/8', 'fd00:ec2::254/128',
]

export function parseBaseUrl(value: string, service: TargetService) {
  // Reverse-Proxy-Präfixe sind Teil der Freigabe. Die Adapter ergänzen feste API-Pfade.
  const input = value.trim()
  if (!/^https?:\/\/[^/?#@\\\s%]+(?:\/[A-Za-z0-9_-]+)*\/?$/i.test(input)) return null
  const url = URL.parse(input)
  if (!url || url.port === '0') return null

  let prefix = url.pathname.replace(/\/$/, '')
  if (service === 'telemetry' && prefix.endsWith('/metrics')) prefix = prefix.slice(0, -8)
  const hostname = ipOnly(url.hostname)
  if (!isIP(hostname) && !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(hostname)) return null
  return { url, hostname, prefix, key: url.origin + prefix }
}

function deniedList(additional: string[]) {
  const lists = { ipv4: new BlockList(), ipv6: new BlockList() }
  for (const cidr of [...forbiddenNetworks, ...additional]) {
    const [address, bits, extra] = cidr.split('/')
    const family = isIP(address)
    if (!family || extra !== undefined || !/^\d{1,3}$/.test(bits ?? '') ||
        Number(bits) > (family === 6 ? 128 : 32)) throw new Error('Invalid denied network')
    lists[ipType(address)].addSubnet(address, Number(bits), ipType(address))
  }
  return lists
}

type ManagedTarget = NonNullable<ReturnType<typeof parseBaseUrl>> & {
  token?: string; permits: (address: string) => boolean; caFile?: string; verify: (certificate: X509Certificate) => boolean
}
type ManagedLookup = (service: TargetService, value: string, probeId?: string, resolveSecret?: boolean) =>
  Promise<{ owned: boolean; available?: boolean; key?: string; target?: ManagedTarget }>

export function createTargetPolicy(raw: unknown, additionalDenied: string[], env: NodeJS.ProcessEnv, managed?: ManagedLookup) {
  const denied = deniedList(additionalDenied)
  const rules = new Map<string, { addresses: BlockList; token?: string; residency?: { inventoryUrl: string; version: string } }>()

  function permitsAddress(address: string) {
    // Mapped Adressen und lokale Dienste bleiben auch bei expliziten Freigaben ausgeschlossen.
    const type = ipType(address)
    return Boolean(isIP(address)) && !denied[type].check(address, type)
  }

  function permitsHost(host: string) {
    if (isIP(host)) return permitsAddress(host)
    return !/(^|\.)localhost$/.test(host) && !/(^|\.)svc(\.|$)/.test(host) &&
      !['kubernetes', 'metadata', 'metadata.google.internal', 'host.docker.internal', 'gateway.docker.internal'].includes(host)
  }

  for (const rule of z.array(ruleSchema).max(256).parse(raw)) {
    const target = parseBaseUrl(rule.url, rule.service)
    if (!target || !permitsHost(target.hostname) || rule.addresses.some((address) => !permitsAddress(address))) {
      throw new Error('Invalid target address')
    }
    const addresses = ipList(rule.addresses)
    if (isIP(target.hostname) && !addresses.check(target.hostname, ipType(target.hostname))) {
      throw new Error('Target IP must match an approved address')
    }
    const token = rule.tokenEnv ? env[rule.tokenEnv] : undefined
    if ((rule.service === 'inference' || rule.service === 'hermes' || rule.service === 'speech' || rule.service === 'comfy' || rule.service === 'multimodal') && !rule.tokenEnv) {
      throw new Error('Target credentials required')
    }
    if (rule.tokenEnv && (target.url.protocol !== 'https:' || !token || !/^[\x21-\x7e]{1,2048}$/.test(token))) {
      throw new Error('Invalid target credential configuration')
    }
    const key = `${rule.service}:${target.key}`
    if (rules.has(key)) throw new Error('Duplicate target')
    const inventory = rule.ollamaResidency && parseBaseUrl(rule.ollamaResidency.inventoryUrl, 'ollama')
    if (rule.ollamaResidency && !inventory) throw new Error('Invalid Ollama inventory binding')
    rules.set(key, { addresses, token, ...(inventory && rule.ollamaResidency
      ? { residency: { inventoryUrl: inventory.key, version: rule.ollamaResidency.version } } : {}) })
  }

  const managedInventories = new Set<string>()
  for (const { residency } of rules.values()) {
    if (!residency) continue
    if (!rules.has(`ollama:${residency.inventoryUrl}`) || managedInventories.has(residency.inventoryUrl)) {
      throw new Error('Ollama residency requires a unique approved inventory binding')
    }
    managedInventories.add(residency.inventoryUrl)
  }

  function ruleFor(service: TargetService, value: string) {
    const target = parseBaseUrl(value, service)
    const rule = target && rules.get(`${service}:${target.key}`)
    return target && rule ? { ...target, ...rule } : null
  }

  return {
    approvedUrl(service: TargetService, value: string) {
      return ruleFor(service, value)?.key ?? null
    },
    ruleFor,
    async approvedEndpoint(service: TargetService, value: string) {
      const match = await managed?.(service, value, undefined, false)
      if (match?.owned) return match.available ? match.key ?? null : null
      return ruleFor(service, value)?.key ?? null
    },
    async connectionTarget(service: TargetService, value: string) {
      const match = await managed?.(service, value)
      if (match?.owned) return match.target?.caFile ? match.target : null
      const target = ruleFor(service, value)
      return target && { ...target, permits: (address: string) => permitsAddress(address) && target.addresses.check(address, ipType(address)),
        caFile: undefined, verify: undefined }
    },
    ollamaResidency(inferenceUrl: string, inventoryUrl: string) {
      const residency = ruleFor('inference', inferenceUrl)?.residency
      return residency?.inventoryUrl === ruleFor('ollama', inventoryUrl)?.key ? residency : undefined
    },
    permitsAddress(address: string, approved: BlockList) {
      return permitsAddress(address) && approved.check(address, ipType(address))
    },
  }
}

export type TargetPolicy = ReturnType<typeof createTargetPolicy>
