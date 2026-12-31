import { createHash, createPrivateKey, createPublicKey, randomBytes, randomUUID, sign } from 'node:crypto'
import { z } from 'zod'
import { designCapabilities, designDelegation, designPaths } from '../security/pairing/design-protocol.js'
import { tradingProof, tradingRoot, tradingScopes } from '../security/pairing/trading-protocol.js'
import { isTradingTool, tradingTools, type TradingTool } from './trading.js'
import { ApiError } from '../../http/errors.js'
import { operations, cpMutation, isCpDraft, type AppOperation, type CpDraftTool } from './catalog.js'
import type { AppGrant, AppTarget } from './deployment.js'
import { createAppTransport, isCpOperation, type CpOperation } from './transport.js'

const contract = () => new ApiError(502, 'APP_CONTRACT_MISMATCH', 'The application response does not match the registered contract.')
const uuid = z.uuid()
const stamp = z.iso.datetime({ offset: true })
const text = z.string().max(512)
const timeZone = 'Europe/Berlin'
const savedRecord = z.object({ id: uuid, title: text, status: text })
const task = savedRecord.extend({ dueDate: z.union([z.iso.date(), stamp]).nullable() })
const event = z.object({ id: uuid, title: text, startAt: stamp, isPrivate: z.boolean() })
const project = savedRecord.extend({ version: stamp })
const page = <S extends z.ZodType>(schema: S) => z.object({
  items: z.array(schema).max(25), nextCursor: uuid.nullable(),
})
const cpPolicy = z.strictObject({
  classification: z.enum(['INTERNAL', 'PERSONAL', 'CONFIDENTIAL', 'RESTRICTED']),
  handling: z.literal('LOCAL_ONLY'),
  source: z.string().max(100),
})
const cpCapabilities = z.object({
  version: z.literal('1'), policyVersion: z.literal(3), dataPolicy: cpPolicy,
  operations: z.array(z.object({ id: z.string().max(80) })).max(64),
  mutations: z.array(z.object({ id: z.string().max(80) })).max(40).optional(),
})
const cpBriefing = z.object({
  date: z.iso.date(), timeZone: z.literal(timeZone), generatedAt: stamp, dataPolicy: cpPolicy,
  tasks: page(task).optional(),
  projects: page(project).optional(),
  calendar: z.object({ own: page(event).optional() }),
})
const cpCustomers = page(z.object({
  id: uuid, firstName: text.nullable(), lastName: text.nullable(), companyName: text.nullable(), customerNumber: text.nullable(),
})).extend({ dataPolicy: cpPolicy })
const cpDraft = z.object({
  dataPolicy: cpPolicy,
  draft: z.object({
    id: uuid, operation: cpMutation, runId: uuid, prepareStepId: uuid,
    status: z.enum(['pending', 'approved', 'rejected', 'expired', 'succeeded', 'failed', 'conflict', 'cancelled']),
    expiresAt: stamp, fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    decidedById: uuid.nullable().optional(), result: z.object({ id: uuid }).optional(),
  }),
})
const homeState = z.object({
  entity_id: z.string(), state: z.string().max(255), last_updated: stamp,
  attributes: z.object({ unit_of_measurement: z.string().max(32).optional(),
    temperature_unit: z.enum(['°C', '°F']).optional() }),
})

function parse<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const result = schema.safeParse(value)
  if (!result.success) throw contract()
  return result.data
}

export function cpDelegation(target: AppTarget, grant: AppGrant, operation: CpOperation, run: string, step: string,
  body: string, env: NodeJS.ProcessEnv = process.env, now = Math.floor(Date.now() / 1000), managedKey?: string) {
  const config = target.cp
  const pem = target.managed ? managedKey : config?.keyEnv && env[config.keyEnv]
  if (!config || !pem || grant.tenant !== config.tenant || !uuid.safeParse(run).success || !uuid.safeParse(step).success) {
    throw new ApiError(403, 'APP_UNAUTHORIZED', 'The application identity has no verified delegation.')
  }
  try {
    const key = createPrivateKey(pem)
    if (key.asymmetricKeyType !== 'ed25519') throw new Error()
    const kid = createHash('sha256').update(createPublicKey(key).export({ type: 'spki', format: 'der' })).digest('hex')
    const header = { alg: 'EdDSA', typ: 'cp-delegation+jwt', kid }
    const claims = {
      iss: config.issuer, aud: config.audience, sub: grant.subject, tenant: config.tenant,
      service: config.service, token: config.token, run, step, operation,
      bodyHash: createHash('sha256').update(body).digest('hex'), serviceGrantVersion: config.serviceGrantVersion,
      tokenGrantVersion: config.tokenGrantVersion, policyVersion: 3,
      iat: now, nbf: now, exp: now + 30, jti: randomBytes(18).toString('base64url'),
    }
    const input = [header, claims].map(value => Buffer.from(JSON.stringify(value)).toString('base64url')).join('.')
    return input + '.' + sign(null, Buffer.from(input), key).toString('base64url')
  } catch {
    throw new ApiError(403, 'APP_UNAUTHORIZED', 'The application identity has no verified delegation.')
  }
}

function label(value: string) { return value.trim().slice(0, 200) || 'Ohne Bezeichnung' }
function record({ id, title, status }: z.infer<typeof savedRecord>) { return { id, label: label(title), status: label(status) } }

function link(target: AppTarget, path: string) {
  return { path, ...(target.webOrigin ? { url: target.webOrigin + path } : {}) }
}

function mock(name: AppOperation, input: unknown, step: string, now: Date, approved: boolean) {
  const info = { retrievedAt: now.toISOString(), synthetic: true }
  switch (name) {
    case 'cp_daily_briefing': {
      const { date } = parse(operations[name].input, input)
      return { ...info, date: date ?? new Intl.DateTimeFormat('sv-SE', { timeZone }).format(now), timeZone,
        tasks: [], appointments: [], projects: [] }
    }
    case 'cp_project_status': {
      const { id } = parse(operations[name].input, input)
      return { ...info, project: { id, label: 'Synthetisches Projekt', status: 'Offen' }, revision: null }
    }
    case 'cp_own_tasks':
    case 'cp_team_tasks':
    case 'cp_own_calendar':
    case 'cp_company_calendar':
    case 'cp_projects':
    case 'cp_customer_search':
      return { ...info, items: [], nextCursor: null }
    case 'design_library_metadata':
    case 'design_library_search':
      return { ...info, images: [], nextCursor: null }
    case 'design_tag_draft':
    case 'design_import_manifest':
      return { ...info, reference: step, state: approved ? 'draft' : 'denied' }
    case 'design_search': {
      const { tag, after, projectId } = parse(operations[name].input, input)
      return { ...info, items: after ? [] : [{ id: projectId, label: 'Synthetische Designreferenz', revision: 1, tags: [tag] }],
        nextCursor: null }
    }
    case 'design_tags': {
      const { query } = parse(operations[name].input, input)
      const tags = [{ label: 'Eiche', aliases: ['eichenholz', 'oak'] }, { label: 'Hell', aliases: ['helles holz'] },
        { label: 'Minimalistisch', aliases: ['reduziert'] }]
      const needle = query?.toLocaleLowerCase('de')
      return { ...info, tags: needle ? tags.filter(tag => [tag.label, ...tag.aliases]
        .some(value => value.toLocaleLowerCase('de').includes(needle))) : tags }
    }
    case 'design_image': {
      const { assetId } = parse(operations[name].input, input)
      return { ...info, item: { id: assetId, label: 'Synthetische Designreferenz', revision: 1, tags: ['Eiche', 'Hell'] } }
    }
    case 'design_similar': {
      parse(operations[name].input, input)
      return { ...info, items: [] }
    }
    case 'design_briefing': {
      const { assetId, goal, prefer, avoid } = parse(operations[name].input, input)
      return { ...info, reference: assetId, goal, prefer, avoid }
    }
    case 'design_import_prepare':
      return { ...info, reference: step, state: 'draft' }
    case 'home_state': {
      const { entity } = parse(operations[name].input, input)
      return { ...info, entity, value: entity.startsWith('sensor.') ? 42 : 'on',
        unit: entity.startsWith('sensor.') ? 'W' : null, observedAt: info.retrievedAt, state: 'observed' }
    }
    case 'home_forecast': {
      const { entity } = parse(operations[name].input, input)
      return { ...info, entity, temperatureUnit: '°C', forecast: [{ at: new Date(now.getTime() + 1800000).toISOString(),
        condition: 'cloudy', temperature: 16, precipitationProbability: 20 }] }
    }
    case 'cp_customer_draft':
    case 'cp_task_draft':
    case 'cp_measurement_draft':
    case 'cp_project_draft':
      return approved ? { ...info, state: 'pending', reference: step, operation: operations[name].scope,
        fingerprint: createHash('sha256').update(JSON.stringify([step, input])).digest('hex'),
        expiresAt: new Date(now.getTime() + 120000).toISOString() } : { ...info, state: 'denied', reference: step }
    case 'cp_project_commit': {
      const { operation, fingerprint } = parse(operations[name].input, input)
      return approved ? { ...info, state: 'succeeded', reference: step, operation, fingerprint, objectId: step,
        expiresAt: new Date(now.getTime() + 120000).toISOString() } : { ...info, state: 'denied', reference: step }
    }
    default:
      return { ...info, state: approved ? 'simulated' : 'denied', reference: step }
  }
}

function mutationArguments(name: CpDraftTool, input: unknown) {
  switch (name) {
    case 'cp_customer_draft': {
      const { street, houseNumber, postalCode, city, ...fields } = parse(operations[name].input, input)
      return { ...fields, ...(street ? { address: { street, houseNumber, postalCode, city } } : {}) }
    }
    case 'cp_project_draft': {
      const { title, customerId } = parse(operations[name].input, input)
      return { title, customerId }
    }
    case 'cp_task_draft':
      return { ...parse(operations[name].input, input), isPrivate: false }
    case 'cp_measurement_draft':
      return { ...parse(operations[name].input, input), type: 'measurement', allDay: false }
  }
}

export function createConnectors(transport = createAppTransport(), managedDelegation?: (target: AppTarget) => Promise<string | undefined>) {
  async function delegate(target: AppTarget, grant: AppGrant, scope: CpOperation, origin: { run: string; step: string }, body: string) {
    const key = target.managed && await managedDelegation?.(target)
    return cpDelegation(target, grant, scope, origin.run, origin.step, body, undefined, undefined, key || undefined)
  }
  async function design(target: AppTarget, subject: string, origin: { run: string; step: string },
    operation: keyof typeof designPaths, signal: AbortSignal, body?: string) {
    const key = await managedDelegation?.(target)
    if (!target.design || !target.managed?.clientTls || !key || !target.design.scopes.includes(operation)) {
      throw new ApiError(403, 'APP_UNAUTHORIZED', 'The Design Suite operation is unavailable.')
    }
    const proof = designDelegation(target.design, key, subject, origin.run, origin.step, operation, body ?? '')
    return transport.design(target, operation, signal, proof, body)
  }
  async function trading(target: AppTarget, name: TradingTool | 'get_capabilities' | 'test_connection', origin: { run: string; step: string },
    signal: AbortSignal, args?: { id?: string; after?: string }) {
    const key = await managedDelegation?.(target)
    const account = target.trading
    if (!account || !target.managed?.clientTls || !key || (isTradingTool(name) && !account.scopes.includes(tradingTools[name].scope))) {
      throw new ApiError(403, 'APP_UNAUTHORIZED', 'The TradingCockpit operation is unavailable.')
    }
    const path = transport.tradingPath(name, args)
    const proof = tradingProof(key, account, { account, ...origin, method: 'GET', path,
      operation: isTradingTool(name) ? tradingTools[name].id : name,
      purpose: name === 'test_connection' ? 'connection-test' : 'trading-research' })
    return transport.trading(target, path, signal, proof)
  }
  async function probe(target: AppTarget, signal: AbortSignal, verify = false) {
    if (target.type === 'CP') {
      const value = parse(cpCapabilities, await transport.cp(target, 'integration.capabilities.read', signal))
      if (value.dataPolicy.source !== 'integration.capabilities.read') throw contract()
      return [...value.operations, ...(value.mutations ?? [])].map(operation => operation.id)
    }
    if (target.type === 'DESIGN' && target.design) {
      const subject = target.design.verificationSubject
      const origin = { run: randomUUID(), step: randomUUID() }
      if (verify) parse(z.strictObject({ status: z.literal('verified'), version: z.literal('1.0'), verifiedAt: stamp }),
        await design(target, subject, origin, 'integration.connection.verify', signal, '{}'))
      const value = parse(designCapabilities, await design(target, subject, { ...origin, step: randomUUID() }, 'integration.capabilities', signal))
      if (value.capabilities.some(entry => entry.id !== entry.scope || entry.path !== designPaths[entry.id] ||
          entry.method !== (entry.id === 'integration.capabilities' ? 'GET' : 'POST'))) throw contract()
      return value.capabilities.map(entry => entry.scope)
    }
    if (target.type === 'TRADING' && target.trading) {
      const origin = { run: randomUUID(), step: randomUUID() }
      if (verify) parse(z.strictObject({ version: z.literal('1'), status: z.literal('ok') }),
        await trading(target, 'test_connection', origin, signal))
      const actual = parse(z.object({ application: z.literal('TradingCockpit'), version: z.literal('1'),
        mode: z.literal('read-only'), dataPolicy: z.literal('LOCAL_ONLY'), profile: z.literal('trading'),
        operations: z.array(z.object({ operationId: z.string(), method: z.literal('GET'),
          path: z.string(), scope: tradingScopes })).max(Object.keys(tradingTools).length) }),
      await trading(target, 'get_capabilities', { ...origin, step: randomUUID() }, signal))
      for (const entry of actual.operations) {
        const tool = Object.values(tradingTools).find(tool => tool.id === entry.operationId)
        if (!tool || entry.path !== tradingRoot + tool.path || entry.scope !== tool.scope || !target.trading.scopes.includes(entry.scope)) throw contract()
      }
      return [...new Set(actual.operations.map(entry => entry.scope))]
    }
    if (target.type === 'GENERIC') {
      parse(z.object({ status: z.enum(['ok', 'healthy', 'ready']) }), await transport.genericProbe(target, signal))
      return ['health.read']
    }
    if (target.type === 'HOME') {
      parse(z.strictObject({ message: z.literal('API running.') }), await transport.home(target, signal))
      return ['entity.read', ...(target.allowForecast ? ['forecast.read'] : []), ...(target.allowDeviceActions ? ['light.write'] : [])]
    }
    return []
  }

  async function invoke(name: AppOperation, input: unknown, grant: AppGrant, origin: { run: string; step: string },
    signal: AbortSignal, target?: AppTarget, approved = false) {
    const operation = operations[name]
    const now = new Date()
    if (!target && isTradingTool(name)) throw contract()
    if (!target) return parse(operation.output, mock(name, input, origin.step, now, approved))
    const info = { retrievedAt: now.toISOString(), synthetic: false }
    if (isCpDraft(name) || name === 'cp_project_commit') {
      if (!approved) return parse(operation.output, mock(name, input, origin.step, now, false))
      const readDraft = async (scope: CpOperation, body: object) => {
        const bytes = JSON.stringify(body)
        const signed = await delegate(target, grant, scope, origin, bytes)
        const value = parse(cpDraft, await transport.cp(target, scope, signal, bytes, signed))
        if (value.dataPolicy.source !== scope || value.dataPolicy.classification !== 'CONFIDENTIAL' ||
            value.draft.runId !== origin.run) throw contract()
        return value.draft
      }
      let draft
      if (isCpDraft(name)) {
        const args = mutationArguments(name, input)
        if (name === 'cp_customer_draft') {
          const values = parse(operations[name].input, input)
          const search = (values.companyName || [values.firstName, values.lastName].filter(Boolean).join(' ')).trim()
          if (search.length >= 2 && search.length <= 100) {
            const body = JSON.stringify({ search, limit: 10 })
            const lookup = 'customers.search.basic'
            const checked = parse(cpCustomers, await transport.cp(target, lookup, signal, body,
              await delegate(target, grant, lookup, origin, body)))
            if (checked.dataPolicy.source !== lookup || checked.dataPolicy.classification !== 'PERSONAL') throw contract()
            const existing = checked.items.some(item =>
              (item.companyName || [item.firstName, item.lastName].filter(Boolean).join(' ')).trim().localeCompare(search, 'de', { sensitivity: 'base' }) === 0)
            if (existing) throw new ApiError(409, 'APP_CUSTOMER_DUPLICATE', 'A matching customer must be reviewed before creating a draft.')
          }
        }
        draft = await readDraft('integration.mutation.prepare', {
          operation: operations[name].scope, idempotencyKey: origin.step, args,
        })
        if (draft.prepareStepId !== origin.step || draft.operation !== operations[name].scope) throw contract()
      } else {
        const args = parse(operations[name].input, input)
        const previous = await readDraft('integration.mutation.status', { id: args.draftId })
        if (previous.id !== args.draftId || previous.operation !== args.operation || previous.fingerprint !== args.fingerprint) throw contract()
        if (!grant.scopes.includes(previous.operation)) throw new ApiError(403, 'APP_UNAUTHORIZED', 'The target action is unavailable.')
        if (previous.status !== 'approved' || !previous.decidedById || !grant.externalActorId ||
            previous.decidedById === grant.externalActorId || new Date(previous.expiresAt) <= new Date()) {
          throw new ApiError(409, 'APP_CP_APPROVAL_REQUIRED', 'The current CP draft requires approval by a different CP user.')
        }
        draft = await readDraft('integration.mutation.execute', { id: args.draftId, fingerprint: args.fingerprint })
        if (draft.id !== args.draftId || draft.operation !== args.operation || draft.fingerprint !== args.fingerprint ||
            draft.status === 'succeeded' && !draft.result) throw contract()
      }
      return parse(operation.output, { ...info, reference: draft.id, state: draft.status,
        expiresAt: draft.expiresAt, fingerprint: draft.fingerprint, operation: draft.operation, objectId: draft.result?.id })
    }
    if (name === 'home_light_set') {
      if (!approved) return parse(operation.output, mock(name, input, origin.step, now, false))
      const { entity, desired, observed, observedAt } = parse(operations[name].input, input)
      const current = parse(homeState, await transport.home(target, signal, entity))
      if (current.entity_id !== entity || current.state !== observed ||
          Date.parse(current.last_updated) !== Date.parse(observedAt)) {
        throw new ApiError(409, 'APP_CONFLICT', 'The approved device state changed.')
      }
      if (current.state !== desired) {
        try {
          await transport.homeLight(target, signal, entity, desired)
        } catch (error) {
          if (error instanceof ApiError && ['APP_CONFLICT', 'APP_UNAUTHORIZED', 'APP_TARGET_BLOCKED'].includes(error.code)) throw error
          // The device may already have changed state. Reconcile with GET, never resend.
        }
      }
      const updated = parse(homeState, await transport.home(target, signal, entity))
      if (updated.entity_id !== entity || updated.state !== desired) {
        throw new ApiError(409, 'APP_DEVICE_STATE_UNKNOWN', 'The requested device state could not be verified.')
      }
      return parse(operation.output, { ...info, entity, value: updated.state, unit: null,
        observedAt: updated.last_updated, state: 'observed' })
    }
    if (name === 'home_forecast') {
      const { entity, hours } = parse(operations[name].input, input)
      const current = parse(homeState, await transport.home(target, signal, entity))
      if (current.entity_id !== entity) throw contract()
      const unit = current.attributes.temperature_unit ?? null
      if (['unknown', 'unavailable'].includes(current.state)) {
        return parse(operation.output, { ...info, entity, temperatureUnit: unit, forecast: [] })
      }
      const raw = await transport.homeForecast(target, signal, entity)
      const response = parse(z.object({ service_response: z.record(z.string().max(100), z.object({
        forecast: z.array(z.object({
          datetime: stamp, condition: z.string().regex(/^[a-z-]{1,32}$/).nullable().optional(),
          temperature: z.number().finite().nullable().optional(),
          precipitation_probability: z.number().min(0).max(100).nullable().optional(),
        })).max(192),
      })) }), raw)
      if (Object.keys(response.service_response).length !== 1 || !response.service_response[entity]) throw contract()
      const forecast = response.service_response[entity].forecast
        .filter(row => Date.parse(row.datetime) >= now.getTime() && Date.parse(row.datetime) <= now.getTime() + hours * 3600000)
        .sort((a, b) => Date.parse(a.datetime) - Date.parse(b.datetime)).slice(0, hours)
        .map(row => ({ at: row.datetime, condition: row.condition ?? null,
          temperature: unit ? row.temperature ?? null : null, precipitationProbability: row.precipitation_probability ?? null }))
      return parse(operation.output, { ...info, entity, temperatureUnit: unit, forecast })
    }
    if (name === 'home_state') {
      const { entity } = parse(operation.input, input) as z.infer<typeof operations.home_state.input>
      const state = parse(homeState, await transport.home(target, signal, entity))
      const observed = new Date(state.last_updated)
      const unavailable = state.entity_id !== entity || ['unavailable', 'unknown'].includes(state.state) || observed > now
      const numeric = /^-?\d+(?:\.\d+)?$/.test(state.state) && Number.isFinite(Number(state.state))
      const simple = /^[a-z][a-z0-9_-]{0,40}$/.test(state.state)
      return parse(operation.output, {
        ...info, entity, value: unavailable ? null : numeric ? Number(state.state) : simple ? state.state : null,
        unit: unavailable ? null : state.attributes.unit_of_measurement ?? null,
        observedAt: unavailable ? null : observed.toISOString(),
        state: unavailable || !numeric && !simple ? 'unavailable' : now.getTime() - observed.getTime() > 900_000 ? 'stale' : 'observed',
      })
    }
    if (isTradingTool(name)) {
      if (!target.trading || grant.tenant !== target.trading.tenantId || grant.externalActorId !== target.trading.accountId)
        throw new ApiError(403, 'APP_UNAUTHORIZED', 'The TradingCockpit account is unavailable.')
      const tool = tradingTools[name]
      const args = parse(tool.input, input)
      const raw = await trading(target, name, origin, signal, args)
      const value = parse(z.object({ version: z.literal('1'), source: z.literal('TradingCockpit'), retrievedAt: stamp, data: tool.data }), raw)
      return parse(tool.output, { ...info, retrievedAt: value.retrievedAt, data: value.data })
    }
    if (name === 'design_library_metadata' || name === 'design_library_search' || name === 'design_tag_draft' || name === 'design_import_manifest') {
      const args = parse(operations[name].input, input)
      if (grant.tenant !== target.design?.tenant || !target.design.projectIds.includes(args.projectId) ||
          !grant.resources.includes(args.projectId)) throw new ApiError(403, 'APP_UNAUTHORIZED', 'The Design Suite project is unavailable.')
      if ((name === 'design_tag_draft' || name === 'design_import_manifest') && !approved) return parse(operation.output, mock(name, input, origin.step, now, false))
      const raw = await design(target, grant.subject, origin, operations[name].scope, signal, JSON.stringify(args))
      if (name === 'design_library_metadata' || name === 'design_library_search') {
        const value = parse(z.strictObject({ images: z.array(z.strictObject({ id: uuid, title: z.string().max(512).nullable(),
          projectId: uuid, policyRevision: z.number().int().positive() })).max(20), nextCursor: uuid.nullable() }), raw)
        if (value.images.some(image => image.projectId !== args.projectId || ('imageId' in args && args.imageId && image.id !== args.imageId))) throw contract()
        return parse(operation.output, { ...info, ...value })
      }
      const value = parse(z.strictObject({ id: uuid, status: z.literal('DRAFT') }), raw)
      return parse(operation.output, { ...info, reference: value.id, state: 'draft' })
    }
    if (operation.app === 'DESIGN' || name === 'home_light_draft') throw contract()
    const args = parse(operations[name].input, input)
    const paged = name !== 'cp_daily_briefing' && name !== 'cp_project_status'
    const body = JSON.stringify({ ...args, ...(paged ? { limit: 10 } : {}),
      ...(name === 'cp_own_tasks' ? { view: 'mine', status: 'active' } :
        name === 'cp_team_tasks' ? { view: 'accessible', status: 'active' } : {}) })
    const scope = operations[name].scope
    if (!isCpOperation(scope)) throw contract()
    const signed = await delegate(target, grant, scope, origin, body)
    const raw = await transport.cp(target, scope, signal, body, signed)
    if (name === 'cp_daily_briefing') {
      const value = parse(cpBriefing, raw)
      if (value.dataPolicy.source !== scope || value.dataPolicy.classification !== 'CONFIDENTIAL') throw contract()
      return parse(operations[name].output, { ...info, date: value.date, timeZone, retrievedAt: value.generatedAt,
        tasks: value.tasks?.items.map(item => ({ ...record(item), due: item.dueDate, ...link(target, `/Aufgaben?auftrag=${item.id}`) })) ?? [],
        appointments: value.calendar.own?.items.filter(item => !item.isPrivate)
          .map(({ id, title, startAt }) => ({ id, label: label(title), due: startAt })) ?? [],
        projects: value.projects?.items.map(item => ({ ...record(item), ...link(target, `/Projects/${item.id}`) })) ?? [] })
    }
    if (name === 'cp_project_status') {
      const value = parse(z.object({ project, dataPolicy: cpPolicy }), raw)
      if (value.dataPolicy.source !== scope || value.dataPolicy.classification !== 'CONFIDENTIAL' ||
          value.project.id !== (args as z.infer<typeof operations.cp_project_status.input>).id) throw contract()
      return parse(operations[name].output, { ...info, project: { ...record(value.project), ...link(target, `/Projects/${value.project.id}`) }, revision: value.project.version })
    }
    if (name === 'cp_own_tasks' || name === 'cp_team_tasks') {
      const value = parse(page(task).extend({ dataPolicy: cpPolicy }), raw)
      if (value.dataPolicy.source !== scope || value.dataPolicy.classification !== 'CONFIDENTIAL') throw contract()
      return parse(operation.output, { ...info, items: value.items.map(item => ({
        ...record(item), due: item.dueDate, ...link(target, `/Aufgaben?auftrag=${item.id}`),
      })), nextCursor: value.nextCursor })
    }
    if (name === 'cp_own_calendar' || name === 'cp_company_calendar') {
      const value = parse(page(event).extend({ dataPolicy: cpPolicy }), raw)
      if (value.dataPolicy.source !== scope || value.dataPolicy.classification !== 'PERSONAL') throw contract()
      return parse(operation.output, { ...info, items: value.items.filter(item => !item.isPrivate)
        .map(item => ({ id: item.id, label: label(item.title), due: item.startAt })), nextCursor: value.nextCursor })
    }
    if (name === 'cp_projects') {
      const value = parse(page(project).extend({ dataPolicy: cpPolicy }), raw)
      if (value.dataPolicy.source !== scope || value.dataPolicy.classification !== 'CONFIDENTIAL') throw contract()
      return parse(operation.output, { ...info, items: value.items.map(item => ({
        ...record(item), ...link(target, `/Projects/${item.id}`),
      })), nextCursor: value.nextCursor })
    }
    const value = parse(cpCustomers, raw)
    if (value.dataPolicy.source !== scope || !['INTERNAL', 'PERSONAL'].includes(value.dataPolicy.classification)) throw contract()
    return parse(operations[name].output, { ...info, items: value.items.map(({ id, companyName, firstName, lastName, customerNumber }) => ({
      id, ...link(target, `/Kontakte/info/${id}`), label: label(companyName || [firstName, lastName].filter(Boolean).join(' ') || customerNumber || ''),
    })), nextCursor: value.nextCursor })
  }

  return { invoke, probe }
}
