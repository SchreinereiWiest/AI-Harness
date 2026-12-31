import { BlockList, isIP } from 'node:net'
import { z } from 'zod'
import { invalid, protectedConfig } from './bootstrap.js'

export const serviceKinds = ['APP_CP', 'APP_HOME', 'APP_DESIGN', 'APP_TRADING', 'APP_GENERIC', 'NODE', 'COMPUTE_OLLAMA', 'COMPUTE_TELEMETRY',
  'COMPUTE_INFERENCE', 'COMPUTE_HERMES', 'COMPUTE_SPEECH', 'COMPUTE_COMFY', 'COMPUTE_MULTIMODAL'] as const
const dns = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/
const cidr = z.string().regex(/^[\d.]+\/\d{1,2}$/).refine(value => {
  const [address, bits] = value.split('/')
  return isIP(address) === 4 && Number(bits) >= 8 && Number(bits) <= 32
})
const zoneId = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/)
const zoneSchema = z.strictObject({
  id: zoneId, kinds: z.array(z.enum(serviceKinds)).min(1).max(serviceKinds.length),
  dnsSuffix: z.string().max(200).regex(dns), networks: z.array(cidr).min(1).max(16),
  ports: z.array(z.number().int().min(1).max(65535)).min(1).max(16),
  clusterService: z.boolean().default(false), allowLive: z.boolean().default(false),
})
const policySchema = z.strictObject({
  zones: z.array(zoneSchema).max(32).refine(zones => new Set(zones.map(zone => zone.id)).size === zones.length),
  denied: z.array(cidr).max(64).default([]),
})
type Zone = z.infer<typeof zoneSchema>
const forbiddenPorts = new Set([22, 2375, 2376, 2379, 2380, 3306, 5432, 5440, 6443, 10250, 10255])
const forbiddenAddress = ['0.0.0.0/8', '127.0.0.0/8', '169.254.0.0/16', '168.63.129.16/32', '100.100.100.200/32']

function subnets(ranges: string[]) {
  const list = new BlockList()
  for (const range of ranges) {
    const [address, bits] = range.split('/')
    list.addSubnet(address!, Number(bits), 'ipv4')
  }
  return list
}

export function securityZones(env = process.env) {
  const parsed = env.SECURITY_ZONES_FILE ? protectedConfig(env.SECURITY_ZONES_FILE, policySchema) : { zones: [], denied: [] }
  const denied = subnets([...forbiddenAddress, ...parsed.denied])
  const privateNetworks = subnets(['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'])
  const ranges = new Map(parsed.zones.map(zone => [zone.id, subnets(zone.networks)]))
  function address(zone: Zone, ip: string) {
    return isIP(ip) === 4 && !denied.check(ip, 'ipv4') && privateNetworks.check(ip, 'ipv4') &&
      Boolean(ranges.get(zone.id)?.check(ip, 'ipv4'))
  }

  function endpoint(zoneId: string, kind: string, value: string) {
    const zone = parsed.zones.find(entry => entry.id === zoneId && entry.kinds.some(allowed => allowed === kind))
    const url = z.url().safeParse(value)
    const target = url.success && URL.parse(value)
    if (!zone || !target || !/^https:\/\/[a-z\d.-]+(?::\d+)?(?:\/[A-Za-z0-9_-]+)*\/?$/.test(value) ||
      !dns.test(target.hostname) || isIP(target.hostname) || !target.hostname.endsWith('.' + zone.dnsSuffix) ||
      /(^|\.)(localhost|metadata|kubernetes)(\.|$)/.test(target.hostname) ||
      (!zone.clusterService && /(^|\.)svc(\.|$)/.test(target.hostname)) ||
      (zone.clusterService && !/^[a-z\d-]+\.[a-z\d-]+\.svc(?:\.cluster\.local)?$/.test(target.hostname)) ||
      (kind.startsWith('APP_') && target.pathname !== '/') ||
      forbiddenPorts.has(Number(target.port)) || !zone.ports.includes(Number(target.port || 443))) throw invalid()
    return { zone, url: target, address: (ip: string) => address(zone, ip),
      key: target.origin + target.pathname.replace(/\/$/, '') }
  }
  return { endpoint, summaries: parsed.zones.map(({ id, kinds, dnsSuffix, ports }) => ({ id, kinds, dnsSuffix, ports })) }
}
