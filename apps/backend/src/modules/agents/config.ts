import { readFileSync } from 'node:fs'
import { createHash, createHmac, createPrivateKey, sign, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { toolNames, toolSchema } from './tool-catalog.js'
import { isAppOperation } from '../integrations/catalog.js'
import type { TargetPolicy } from '../../adapters/compute/policy.js'

const runtimeSchema = z.strictObject({
  url: z.string().max(512),
  pin: z.string().min(1).max(128),
  runtimeModel: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).default('hermes-agent'),
  alias: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/),
  model: z.strictObject({ nodeId: z.uuid(), name: z.string().min(1).max(256), digest: z.string().min(1).max(256) }),
  modelRouting: z.enum(['MANUAL', 'AUTO']).optional(),
  modelZones: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,47}$/)).min(1).max(16).optional(),
  context: z.number().int().min(1024).max(65536),
  output: z.number().int().min(64).max(8192),
  profilePrompts: z.boolean().optional(),
  totalOutput: z.number().int().min(64).max(98304).optional(),
  timeoutMs: z.number().int().min(30000).max(900000).default(180000),
  callbackMs: z.number().int().min(10000).max(895000).optional(),
  modelCalls: z.number().int().min(1).max(12).default(6),
  toolCalls: z.number().int().min(0).max(8).default(0),
  tools: z.array(z.enum(toolNames)).max(toolNames.length).default([]),
  thinking: z.boolean().default(false),
}).refine((value) => value.output < value.context && (!value.totalOutput || value.totalOutput >= value.output) && (!value.callbackMs || value.callbackMs <= value.timeoutMs - 5000) &&
  new Set(value.tools).size === value.tools.length &&
  Boolean(value.tools.length) === Boolean(value.toolCalls))

export function readAgentsConfig(policy: TargetPolicy, env: NodeJS.ProcessEnv = process.env) {
  if (!env.AGENT_RUNTIME?.trim()) return null
  try {
    const profile = runtimeSchema.parse(JSON.parse(env.AGENT_RUNTIME))
    const pool = env.AGENT_RUNTIME_POOL === '1'
    const target = policy.ruleFor('hermes', profile.url)
    const gatewayToken = env.AGENT_GATEWAY_TOKEN
    const signingKey = env.AGENT_DELEGATION_KEY_FILE
      ? readFileSync(env.AGENT_DELEGATION_KEY_FILE, 'utf8').trim() : env.AGENT_DELEGATION_KEY
    if (!signingKey || !/^[a-f0-9]{64}$/.test(signingKey) ||
        (!pool && (!target || !gatewayToken || !/^[a-f0-9]{64}$/.test(gatewayToken) ||
          signingKey === gatewayToken || target.token === gatewayToken || target.token === signingKey))) throw new Error()
    const manifestKey = env.AGENT_MANIFEST_KEY_FILE ? createPrivateKey(readFileSync(env.AGENT_MANIFEST_KEY_FILE)) : undefined
    if (manifestKey && manifestKey.asymmetricKeyType !== 'ed25519' || pool && !manifestKey) throw new Error()
    const manifest = pool || manifestKey || profile.tools.some(isAppOperation)
      ? createHash('sha256').update(JSON.stringify(profile.tools.map(toolSchema))).digest('hex') : undefined
    const signature = createHash('sha256').update(JSON.stringify({ ...profile, ...(manifest ? { manifest } : {}), ...(pool ? { pool } : {}), ...(manifestKey ? { manifestVersion: 2 } : {}) })).digest('hex')
    return { ...profile, modelRouting: profile.modelRouting ?? (pool ? 'AUTO' as const : 'MANUAL' as const), totalOutput: profile.totalOutput ?? profile.output * profile.modelCalls, callbackMs: profile.callbackMs ?? Math.min(150000, profile.timeoutMs - 5000),
      gatewayToken, signingKey, signature, manifest, manifestKey, pool }
  } catch {
    // Private URLs und Zugangsdaten bleiben im Prozess.
    throw new Error('Invalid or missing configuration: AGENT_RUNTIME, AGENT_GATEWAY_TOKEN, AGENT_DELEGATION_KEY, AGENT_MANIFEST_KEY_FILE')
  }
}

export type AgentConfig = NonNullable<ReturnType<typeof readAgentsConfig>>
export const agentId = 'hermes'
export function equalSecret(value: string | undefined, expected: string) {
  return typeof value === 'string' && value.length === expected.length &&
    timingSafeEqual(createHash('sha256').update(value).digest(), createHash('sha256').update(expected).digest())
}
export function delegation(config: AgentConfig, runId: string, ownerId: string, deadline: Date, runtime?: { id: string; revision: number; epoch: number }) {
  return createHmac('sha256', config.signingKey).update(JSON.stringify([runId, ownerId, deadline.toISOString(),
    config.signature, 'chat-tools', ...(runtime ? [runtime.id, runtime.revision, runtime.epoch] : [])])).digest('hex')
}

export function signedOptions(config: AgentConfig, run: string, proof: string, deadline: Date, tools: ReturnType<typeof toolSchema>[]) {
  if (!config.manifestKey) return config.manifest ? tools : undefined
  const offered = Buffer.from(JSON.stringify(tools))
  if (tools.length > 8 || offered.length > 12288) throw new Error('Invalid manifest bounds')
  const payload = Buffer.from(JSON.stringify({
    version: 2, purpose: 'harness-tools', run, delegation: createHash('sha256').update(proof).digest('hex'),
    expires: Math.floor(Math.min(deadline.getTime(), Date.now() + 120000) / 1000),
    catalog: config.manifest, digest: createHash('sha256').update(offered).digest('hex'), tools: offered.toString('base64url'),
  }))
  return { version: 2 as const, payload: payload.toString('base64url'), signature: sign(null, payload, config.manifestKey).toString('base64url') }
}
