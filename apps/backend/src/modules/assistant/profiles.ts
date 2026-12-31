import { isTool } from '../agents/tool-catalog.js'
import { isAppOperation, profileFor } from '../integrations/catalog.js'
import { effectiveBindings, type AppBindings } from '../integrations/policy.js'
import { Router, json as body } from 'express'
import { z } from 'zod'
import type { AssistantOptions, AssistantProfile, AssistantSelection, ChatCapability, ChatMode, TurnResolution } from '@ai-harness/shared'
import type { Database } from '../../db/client.js'
import { ApiError } from '../../http/errors.js'
import type { createAuth } from '../auth/router.js'
import type { AgentConfig } from '../agents/config.js'
import { agentId } from '../agents/config.js'
import { createJobStore, json } from '../inference/store.js'
import { nodeBlockReason, policyFor, snapshots } from '../inference/routing.js'
import { maxOutput, outputLimit, parseInferenceRequest, readInferenceConfig } from '../inference/validation.js'
import type { ComputeModule } from '../compute/index.js'
import type { Tx } from '../agents/store.js'

const id = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/)
const directMode = z.enum(['DIRECT', 'AGENT', 'ANALYSIS', 'CREATIVE'])
export const modelReference = z.strictObject({
  nodeId: z.uuid(), name: z.string().min(1).max(256), digest: z.string().min(1).max(256).nullable(),
})
const unique = (values: string[]) => new Set(values).size === values.length
const profilePolicy = z.strictObject({
  integrationIds: z.array(z.uuid()).max(24).refine(unique).optional(),
  tools: z.array(z.string().refine(isTool)).max(32).refine(unique).optional(),
  dataClasses: z.array(z.enum(['PUBLIC', 'INTERNAL', 'PERSONAL', 'CONFIDENTIAL', 'RESTRICTED'])).max(5).refine(unique).optional(),
  allowDrafts: z.boolean().optional(), allowWrites: z.boolean().optional(),
  contextTokens: z.number().int().min(1024).max(65536).optional(),
  runtimeMs: z.number().int().min(30000).max(900000).optional(),
  modelCalls: z.number().int().min(1).max(12).optional(),
  toolCalls: z.number().int().min(0).max(8).optional(),
})
const settings = z.strictObject({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(512),
  modes: z.array(directMode).min(1).max(4).refine((value) => new Set(value).size === value.length),
  models: z.array(modelReference).max(24),
  defaultOutput: outputLimit.optional(),
  maxOutput: outputLimit.optional(),
  systemPrompt: z.string().trim().max(4096).refine((value) => Buffer.byteLength(value) <= 8192),
  policy: profilePolicy.optional(),
}).refine((entry) => (!entry.defaultOutput || !entry.maxOutput || entry.defaultOutput <= entry.maxOutput))
export const selectionFields = {
  mode: z.enum(['AUTO', 'DIRECT', 'AGENT', 'ANALYSIS', 'CREATIVE']).optional(),
  profileId: id.optional(), model: modelReference.optional(), outputTokens: outputLimit.optional(),
  context: z.enum(['recent', 'message']).optional(),
}
const edit = z.strictObject({ ...settings.shape, enabled: z.boolean(), version: z.number().int().nonnegative() })
const badProfile = () => new ApiError(400, 'INVALID_ASSISTANT_PROFILE', 'Invalid assistant profile.')
const unavailable = () => new ApiError(422, 'ASSISTANT_ROUTE_UNAVAILABLE', 'No approved local route fits the selected profile and budget.')
const changed = () => new ApiError(409, 'PROFILE_CHANGED', 'The assistant profile was modified.')

async function profiles(db: Database | Tx, admin = false) {
  const values = await db.assistantProfile.findMany({ where: admin ? {} : { enabled: true },
    orderBy: { id: 'asc' }, include: { revisions: { orderBy: { version: 'desc' }, take: 1 } },
  })
  return values.flatMap((row): AssistantProfile[] => {
    const current = settings.safeParse(row.revisions[0]?.settings)
    return current.success ? [{ id: row.id, version: row.version, enabled: row.enabled, ...current.data }] : []
  })
}

export async function directChoices(compute: ComputeModule) {
  return (await snapshots(compute)).flatMap((snapshot) => snapshot.inventory.models.flatMap((model) => {
    const policy = policyFor(snapshot, model)
    if (!snapshot.node.enabled || !snapshot.node.inferenceEnabled || snapshot.node.inferenceDrain || !snapshot.inferenceAllowed ||
        model.installed !== true || !policy?.kinds.includes('CHAT') || !policy.memoryMiB) return []
    return [{ model: { name: model.name, digest: model.digest, nodeId: snapshot.node.id },
      context: Math.min(policy.maxContext, 32768), maxOutput: maxOutput(policy), policy,
      ready: !nodeBlockReason(snapshot), loaded: model.loadState === 'loaded' }]
  })).sort((a, b) => Number(b.ready) - Number(a.ready) || Number(b.loaded) - Number(a.loaded) ||
    b.context - a.context || a.model.name.localeCompare(b.model.name) || a.model.nodeId.localeCompare(b.model.nodeId))
}

function sameModel(a: AssistantProfile['models'][number], b: AssistantProfile['models'][number]) {
  return a.nodeId === b.nodeId && a.name === b.name && a.digest === b.digest
}

function allows(profile: AssistantProfile, model: AssistantProfile['models'][number]) {
  return !profile.models.length || profile.models.some((value) => sameModel(value, model))
}

async function choices(db: Database | Tx, compute: ComputeModule, config: AgentConfig | null) {
  const [available, models, definition] = await Promise.all([
    profiles(db), directChoices(compute), config ? db.agentDefinition.findUnique({ where: { id: agentId } }) : null,
  ])
  const agentDeployments = config ? models.filter(entry =>
    (config.modelRouting === 'AUTO' || entry.model.nodeId === config.model.nodeId) &&
    entry.model.name === config.model.name && entry.model.digest === config.model.digest &&
    entry.policy.agent && entry.policy.digest === config.model.digest && entry.policy.maxContext >= config.context &&
    entry.maxOutput >= config.output && (!config.tools.length || entry.policy.agentTools) &&
    (!config.thinking || entry.policy.thinking)) : []
  const agent = config && definition?.enabled && definition.state === 'reachable' && definition.healthSignature === config.signature &&
    agentDeployments.length ? config : null
  return { available, models, agent, agentDeployments }
}

const domainProfiles = new Set<string>(Object.values(profileFor))
const domainIntents = {
  firma: /\b(geschäft|firma|betrieb|firmenaufgaben|carpenters|aufmaß|kundenprojekt)\b/i,
  design: /\b(designreferenzen?|moodboards?|design[ -]suite|möbelstil|bildbibliothek)\b/i,
  home: /\b(pv(?:[- ]ertrag)?|solarleistung|wetter|home[ -]assistant|wohnzimmerlicht|energieertrag)\b/i,
  trading: /\b(depot|watchlist|börse|aktienkurs|trading[ -]?cockpit|portfolioübersicht)\b/i,
}

export function domainIntent(text: string) {
  const matches = Object.entries(domainIntents).filter(([, pattern]) => pattern.test(text)).map(([profile]) => profile)
  if (matches.length > 1) throw new ApiError(422, 'ASSISTANT_CONTEXT_AMBIGUOUS', 'Choose one application context for this request.')
  return matches[0]
}

const names = { AUTO: 'Automatisch', DIRECT: 'Schnell', AGENT: 'Agent', ANALYSIS: 'Analyse', CREATIVE: 'Kreativ' } as const

export async function assistantOptions(db: Database, compute: ComputeModule, config: AgentConfig | null, ownerId?: string): Promise<AssistantOptions> {
  const { available, models, agent, agentDeployments } = await choices(db, compute, config)
  const offered = (await Promise.all(available.map(async profile => {
    const domain = domainProfiles.has(profile.id) || Boolean(profile.policy?.integrationIds?.length)
    if (domain) {
      if (!agent?.manifest || !ownerId) return []
      const bindings = await effectiveBindings(db, ownerId, profile.id, undefined, profile.policy)
      if (!agent.tools.some(name => Object.hasOwn(bindings, name))) return []
    }
    const approved = models.filter(({ model }) => allows(profile, model))
    const modes = profile.modes.filter((mode) => (!domain || mode === 'AGENT') && (mode === 'AGENT' ? agent && agentDeployments.some(({ model }) => allows(profile, model)) && (!profile.systemPrompt || agent.profilePrompts) :
      approved.some((model) => mode !== 'ANALYSIS' || model.context >= 8192 && model.maxOutput > 2048)))
    if (!modes.length) return []
    const { systemPrompt: _systemPrompt, policy: _policy, ...safe } = profile
    return [{ ...safe, modes, models: safe.models.map((model) => ({ ...model, digest: null })) }]
  }))).flat()
  const modes: ChatCapability[] = Object.entries(names).map(([key, label]) => {
    const mode = key as keyof typeof names
    return { mode, label, available: mode === 'AUTO' ? offered.length > 0 : offered.some((profile) => profile.modes.includes(mode)) }
  })
  return { modes, profiles: offered, models: models.map(({ model, context, maxOutput }) => ({ model: { ...model, digest: null }, context, maxOutput })) }
}

export function classify(text: string) {
  if (/\b(passw[oö]rt\w*|api[- ]?keys?|zugangsdaten|private[- ]key|bearer[- ]token)\b/i.test(text) &&
      /\b(senden|teilen|mailen|hochladen|offenlegen|veröffentlichen|send|publish|upload)\b/i.test(text)) {
    throw new ApiError(422, 'ASSISTANT_CLARIFY', 'Clarify the request without credentials or external disclosure.')
  }
  if (/\b(analysier\w*|vergleich\w*|analyse|trade-offs?|evaluate|analy[sz]e)\b/i.test(text)) return 'COMPLEX_ANALYSIS'
  if (/\b(mehrstufig\w*|schritt für schritt|recherchier\w*|mehrere schritte|multi-step)\b/i.test(text)) return 'MULTI_STEP'
  return 'QUICK_QUESTION'
}

export async function resolveAssistant(db: Database | Tx, compute: ComputeModule, config: AgentConfig | null,
  selection: AssistantSelection, chatMode: ChatMode, text: string, ownerId?: string) {
  const { available, models, agent, agentDeployments } = await choices(db, compute, config)
  const requested = selection.mode ?? chatMode
  const intent = requested === 'AUTO' && !selection.profileId ? domainIntent(text) : undefined
  const profileId = selection.profileId ?? intent ?? 'allgemein'
  const profile = available.find(item => item.id === profileId)
  if (!profile) throw unavailable()
  const domain = domainProfiles.has(profileId) || Boolean(profile.policy?.integrationIds?.length)
  const reason = classify(text)
  let bindings: AppBindings | undefined
  if (domain) {
    if (!ownerId || !agent?.manifest || !['AUTO', 'AGENT'].includes(requested)) throw new ApiError(422, 'ASSISTANT_APP_UNAVAILABLE', 'Application capabilities are unavailable.')
    const allowed = await effectiveBindings(db, ownerId, profileId, undefined, profile.policy)
    bindings = Object.fromEntries(agent.tools.flatMap(name => allowed[name] ? [[name, allowed[name]]] : []))
    if (!Object.keys(bindings).length) throw new ApiError(422, 'ASSISTANT_APP_UNAVAILABLE', 'Application capabilities are unavailable.')
  }
  const demo = agent?.tools.filter(name => !isAppOperation(name) && profile.policy?.toolCalls !== 0 &&
    (!profile.policy?.tools || profile.policy.tools.includes(name))) ?? []
  const eligible = models.filter(({ model }) => allows(profile, model) && (!selection.model || (selection.model.nodeId === model.nodeId && selection.model.name === model.name &&
    (!selection.model.digest || selection.model.digest === model.digest))))
  const analysis = eligible.filter((item) => item.context >= 8192 && item.maxOutput > 2048)
  const agentAllowed = agent && profile.modes.includes('AGENT') && agentDeployments.some(({ model }) => allows(profile, model)) && !selection.model && (!profile.systemPrompt || agent.profilePrompts)
  const mode = requested === 'AUTO'
    ? domain ? 'AGENT' : reason === 'MULTI_STEP' && agentAllowed && !demo.length && !selection.outputTokens ? 'AGENT'
      : reason === 'COMPLEX_ANALYSIS' && profile.modes.includes('ANALYSIS') && analysis.length ? 'ANALYSIS'
      : profile.modes.includes('DIRECT') && eligible.length ? 'DIRECT'
      : profile.modes.includes('CREATIVE') && eligible.length ? 'CREATIVE'
      : profile.modes.includes('ANALYSIS') && analysis.length ? 'ANALYSIS'
      : agentAllowed && !demo.length && !selection.outputTokens ? 'AGENT' : null
    : requested
  if (!mode || !profile.modes.includes(mode)) throw unavailable()

  const base = {
    version: 1, profileId: profile.id, profileVersion: profile.version, profileName: profile.name,
    requested, mode, reason: requested === 'AUTO' ? intent ? 'APPLICATION_INTENT' : reason : 'SELECTED', classification: 'LOCAL',
  } as const
  if (mode === 'AGENT') {
    if (!agentAllowed || selection.outputTokens !== undefined) throw unavailable()
    const resolution: TurnResolution = { ...base, model: agent.model.name,
      context: Math.min(agent.context, profile.policy?.contextTokens ?? Infinity), output: Math.min(agent.output, profile.maxOutput ?? Infinity), tools: bindings ? Object.keys(bindings) : demo }
    return { resolution, direct: null, prompt: '', bindings, runtimeMs: profile.policy?.runtimeMs }
  }

  const model = (mode === 'ANALYSIS' ? analysis : eligible)
    .find((item) => !selection.outputTokens || selection.outputTokens <= Math.min(item.maxOutput, profile.maxOutput ?? Infinity))
  if (!model) throw unavailable()
  const context = Math.min(model.context, profile.policy?.contextTokens ?? Infinity, mode === 'DIRECT' && !selection.outputTokens ? 4096 : 32768)
  const output = selection.outputTokens ?? Math.min(profile.defaultOutput ?? model.policy.defaultOutput ??
    (mode === 'ANALYSIS' ? 8192 : mode === 'CREATIVE' ? 4096 : 2048),
  model.maxOutput, profile.maxOutput ?? Infinity, selection.mode ? Math.floor(context / 2) : Math.floor(context / 4))
  const resolution: TurnResolution = { ...base, model: model.model.name, context, output, tools: [] }
  return { resolution, direct: { model: model.model, routing: selection.model || profile.models.length ? 'MANUAL' as const : 'AUTO' as const },
    prompt: profile.systemPrompt ?? '', bindings: undefined, runtimeMs: undefined }
}

export async function runProfile(db: Pick<Database, 'conversationTurn' | 'assistantProfileRevision'>, runId: string) {
  const turn = await db.conversationTurn.findUnique({ where: { runId }, select: { resolution: true } })
  if (!turn?.resolution) return undefined
  const binding = z.object({ profileId: id, profileVersion: z.number().int().positive() }).safeParse(turn.resolution)
  if (!binding.success) throw badProfile()
  const profile = await db.assistantProfileRevision.findUnique({
    where: { profileId_version: { profileId: binding.data.profileId, version: binding.data.profileVersion } },
  })
  const value = settings.safeParse(profile?.settings)
  if (!value.success) throw badProfile()
  return value.data
}

export function createProfilesRouter(db: Database, auth: ReturnType<typeof createAuth>, compute: ComputeModule) {
  const router = Router()
  router.use(auth.requireSession, auth.requireRole('ADMIN'), body({ limit: '32kb' }))
  router.get('/', async (_req, res) => res.json(await profiles(db, true)))
  router.get('/:id/revisions', async (req, res) => {
    const key = id.safeParse(req.params.id)
    if (!key.success) throw badProfile()
    res.json(await db.assistantProfileRevision.findMany({ where: { profileId: key.data }, orderBy: { version: 'desc' }, take: 100 }))
  })
  router.post('/:id/test', async (req, res) => {
    const key = id.safeParse(req.params.id)
    const input = z.strictObject({ text: z.string().trim().min(1).max(500), key: z.uuid() }).safeParse(req.body)
    if (!key.success || !input.success) throw badProfile()
    const { resolution, direct, prompt } = await resolveAssistant(db, compute, null,
      { profileId: key.data, mode: 'AUTO', context: 'message' }, 'DIRECT', input.data.text)
    if (!direct) throw unavailable()
    const request = parseInferenceRequest({ kind: 'CHAT', ...direct, contextTokens: resolution.context, outputTokens: resolution.output,
      messages: [...(prompt ? [{ role: 'system', content: prompt }] : []), { role: 'user', content: input.data.text }] })
    const job = await createJobStore(db, readInferenceConfig()).enqueue(res.locals.user!.id, input.data.key, request)
    res.status(202).json({ id: job.id })
  })
  router.put('/:id', async (req, res) => {
    const key = id.safeParse(req.params.id)
    const value = edit.safeParse(req.body)
    if (!key.success || !value.success) throw badProfile()
    const { version, enabled, ...fields } = value.data
    if (!settings.safeParse(fields).success) throw badProfile()
    if (fields.models.length) {
      const known = await directChoices(compute)
      if (fields.models.some((model) => !known.some((option) => sameModel(option.model, model)))) throw unavailable()
    }
    await db.$transaction(async (tx) => {
      if (!version) {
        const created = await tx.assistantProfile.createMany({ data: { id: key.data, enabled }, skipDuplicates: true })
        if (!created.count) throw changed()
      } else {
        const updated = await tx.assistantProfile.updateMany({ where: { id: key.data, version }, data: { enabled, version: { increment: 1 } } })
        if (!updated.count) throw changed()
      }
      await tx.assistantProfileRevision.create({ data: { profileId: key.data, version: version + 1, settings: json(fields) } })
    })
    res.json((await profiles(db, true)).find((item) => item.id === key.data))
  })
  return router
}
