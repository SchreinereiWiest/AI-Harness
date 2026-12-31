import { z } from 'zod'
import { isTradingTool, tradingTools } from './trading.js'

export const appType = z.enum(['CP', 'DESIGN', 'HOME', 'TRADING', 'GENERIC'])
export type AppType = z.infer<typeof appType>
export const appMode = z.enum(['MOCK', 'TEST', 'LIVE'])
export const profileFor = { CP: 'firma', DESIGN: 'design', HOME: 'home', TRADING: 'trading' } as const
const label = z.string().trim().min(1).max(200)
const uuid = z.uuid()
const date = z.iso.date()
const timestamp = z.iso.datetime({ offset: true })
export const entityId = z.string().max(100).regex(/^(sensor|binary_sensor|weather|light|switch)\.[a-z0-9_]+$/)
const source = { retrievedAt: timestamp, synthetic: z.boolean() }
const record = z.strictObject({ url: z.url({ protocol: /^https$/ }).max(400).optional(), id: uuid, label, status: label.optional(), due: z.union([date, timestamp]).nullable().optional(),
  path: z.string().regex(/^\/(?:Projects\/[a-f0-9-]{36}|Kontakte\/info\/[a-f0-9-]{36}|Aufgaben\?auftrag=[a-f0-9-]{36})$/).optional() })
const recordsPage = z.strictObject({ ...source, items: z.array(record).max(10), nextCursor: uuid.nullable() })
const taskFilters = z.strictObject({ due: z.enum(['today', 'overdue', 'none']).optional(), after: uuid.optional() })
const calendarFilters = z.strictObject({ from: timestamp, to: timestamp, after: uuid.optional() })
  .refine(({ from, to }) => Date.parse(to) > Date.parse(from) && Date.parse(to) - Date.parse(from) <= 31 * 86400000)
const homeResult = z.strictObject({
  ...source, entity: entityId, value: z.union([z.string().max(64), z.number().finite()]).nullable(),
  unit: z.string().max(32).nullable(), observedAt: timestamp.nullable(),
  state: z.enum(['observed', 'stale', 'unavailable']),
})
const syntheticDraft = z.strictObject({
  ...source, synthetic: z.literal(true), state: z.enum(['draft', 'simulated', 'denied']), reference: uuid,
})
export const cpMutation = z.enum(['customers.create', 'projects.create', 'tasks.create', 'calendar.create.production'])
const cpDraftReceipt = z.strictObject({
  ...source, state: z.enum(['pending', 'approved', 'succeeded', 'conflict', 'failed', 'rejected', 'expired', 'cancelled']),
  reference: uuid, expiresAt: timestamp, fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  operation: cpMutation, objectId: uuid.optional(),
})
const read = { version: 1, effect: 'read', dataClass: 'INTERNAL', approval: false } as const

const sha256 = z.string().regex(/^[a-f0-9]{64}$/)
const designDraft = z.union([syntheticDraft, z.strictObject({ ...source, state: z.literal('draft'), reference: uuid })])

export const operations = {
  ...tradingTools,
  design_library_metadata: {
    ...read, app: 'DESIGN', scope: 'library.read.metadata', description: 'Listet freigegebene Bildmetadaten im ausgewählten Designprojekt.',
    input: z.strictObject({ projectId: uuid, imageId: uuid.optional(), after: uuid.optional() }),
    output: z.strictObject({ ...source, images: z.array(z.strictObject({ id: uuid, title: z.string().max(512).nullable(),
      projectId: uuid, policyRevision: z.number().int().positive() })).max(20), nextCursor: uuid.nullable() }),
  },
  design_library_search: {
    ...read, app: 'DESIGN', scope: 'library.search', description: 'Sucht im freigegebenen Designprojekt nach Titeln, Tags und Aliasen.',
    input: z.strictObject({ projectId: uuid, query: z.string().trim().min(2).max(64).regex(/^[\p{L}\p{N} ,.'-]+$/u), after: uuid.optional() }),
    output: z.strictObject({ ...source, images: z.array(z.strictObject({ id: uuid, title: z.string().max(512).nullable(),
      projectId: uuid, policyRevision: z.number().int().positive() })).max(20), nextCursor: uuid.nullable() }),
  },
  design_tag_draft: {
    ...read, app: 'DESIGN', scope: 'tags.draft', effect: 'draft', approval: true,
    description: 'Speichert vorgeschlagene Tags als prüfbaren Entwurf für eine bekannte Bildrevision.',
    input: z.strictObject({ projectId: uuid, imageId: uuid, assetRevision: z.number().int().positive(), contentHash: sha256,
      tagIds: z.array(uuid).min(1).max(15).refine(tags => new Set(tags).size === tags.length) }),
    output: designDraft,
  },
  design_import_manifest: {
    ...read, app: 'DESIGN', scope: 'import.draft', effect: 'draft', approval: true,
    description: 'Speichert eine Importliste mit Dateimetadaten zur fachlichen Prüfung.',
    input: z.strictObject({ projectId: uuid, items: z.array(z.strictObject({ name: z.string().trim().min(1).max(100),
      contentHash: sha256, byteSize: z.number().int().positive(),
      mimeType: z.enum(['image/avif', 'image/jpeg', 'image/png', 'image/webp']) })).min(1).max(12) }),
    output: designDraft,
  },
  cp_daily_briefing: {
    ...read, app: 'CP', dataClass: 'CONFIDENTIAL', scope: 'integration.daily_briefing', description: 'Liest das freigegebene Firmenbriefing für einen Tag.',
    input: z.strictObject({ date: date.optional() }),
    output: z.strictObject({ ...source, date, timeZone: z.literal('Europe/Berlin'), tasks: z.array(record).max(25),
      appointments: z.array(record).max(25), projects: z.array(record).max(25) }),
  },
  cp_own_tasks: {
    ...read, app: 'CP', dataClass: 'CONFIDENTIAL', scope: 'tasks.list', description: 'Listet eigene offene oder fällige Aufgaben.',
    input: taskFilters, output: recordsPage,
  },
  cp_team_tasks: {
    ...read, app: 'CP', dataClass: 'CONFIDENTIAL', scope: 'tasks.read.team', description: 'Listet freigegebene nicht-private Teamaufgaben.',
    input: taskFilters, output: recordsPage,
  },
  cp_own_calendar: {
    ...read, app: 'CP', dataClass: 'PERSONAL', scope: 'calendar.read.own', description: 'Liest eigene freigegebene Termine im gewählten Zeitraum.',
    input: calendarFilters, output: recordsPage,
  },
  cp_company_calendar: {
    ...read, app: 'CP', dataClass: 'PERSONAL', scope: 'calendar.read.company', description: 'Liest Termine aus dem freigegebenen Firmenkalender.',
    input: calendarFilters, output: recordsPage,
  },
  cp_projects: {
    ...read, app: 'CP', dataClass: 'CONFIDENTIAL', scope: 'projects.list', description: 'Listet freigegebene Projekte, optional nach Status gefiltert.',
    input: z.strictObject({ status: z.enum(['inactive', 'active', 'archive']).optional(), after: uuid.optional() }),
    output: recordsPage,
  },
  cp_project_status: {
    ...read, app: 'CP', dataClass: 'CONFIDENTIAL', scope: 'projects.read', description: 'Liest den Status eines freigegebenen Projekts anhand seiner ID.',
    input: z.strictObject({ id: uuid }),
    output: z.strictObject({ ...source, project: record, revision: timestamp.nullable() }),
  },
  cp_customer_search: {
    ...read, app: 'CP', scope: 'customers.search.basic', description: 'Sucht freigegebene Kunden nach Name oder Kundennummer.',
    dataClass: 'PERSONAL',
    input: z.strictObject({ search: z.string().trim().min(2).max(100), after: uuid.optional() }),
    output: z.strictObject({ ...source, items: z.array(record).max(10), nextCursor: uuid.nullable() }),
  },
  cp_customer_draft: {
    ...read, app: 'CP', scope: 'customers.create', description: 'Bereitet einen CP-Kundenentwurf aus den bestätigten Gesprächsdaten vor.',
    effect: 'draft', approval: true, dataClass: 'PERSONAL',
    input: z.strictObject({
      firstName: z.string().trim().min(1).max(100).optional(), lastName: z.string().trim().min(1).max(100).optional(),
      companyName: z.string().trim().min(1).max(160).optional(), email: z.email().max(254).optional(),
      phoneMobile: z.string().trim().min(4).max(60).optional(), street: z.string().trim().min(1).max(160).optional(),
      houseNumber: z.string().trim().min(1).max(20).optional(), postalCode: z.string().trim().min(1).max(20).optional(),
      city: z.string().trim().min(1).max(100).optional(),
    }).refine(value => Boolean(value.lastName || value.companyName) &&
      (!(value.street || value.houseNumber || value.postalCode || value.city) || Boolean(value.street && value.postalCode && value.city))),
    output: z.union([syntheticDraft, cpDraftReceipt]),
  },
  cp_task_draft: {
    ...read, app: 'CP', scope: 'tasks.create', description: 'Bereitet einen internen Arbeitsschritt für ein bestätigtes Projekt vor.',
    effect: 'draft', approval: true, dataClass: 'CONFIDENTIAL',
    input: z.strictObject({ projectId: uuid, title: label, dueDate: date.optional(), info: z.string().trim().max(400).optional() }),
    output: z.union([syntheticDraft, cpDraftReceipt]),
  },
  cp_measurement_draft: {
    ...read, app: 'CP', scope: 'calendar.create.production', description: 'Bereitet einen Aufmaßtermin für ein bestätigtes Projekt vor.',
    effect: 'draft', approval: true, dataClass: 'PERSONAL',
    input: z.strictObject({ projectId: uuid, title: label, startAt: timestamp, endAt: timestamp })
      .refine(({ startAt, endAt }) => Date.parse(endAt) > Date.parse(startAt) && Date.parse(endAt) - Date.parse(startAt) <= 8 * 3600000),
    output: z.union([syntheticDraft, cpDraftReceipt]),
  },
  cp_project_draft: {
    ...read, app: 'CP', scope: 'projects.create', description: 'Bereitet in der freigegebenen CP-Testumgebung einen Projektentwurf für einen bestätigten Kunden vor.',
    effect: 'draft', approval: true,
    input: z.strictObject({ customerId: uuid, title: label, revision: z.number().int().nonnegative() }),
    output: z.union([syntheticDraft, cpDraftReceipt]),
  },
  cp_project_commit: {
    ...read, app: 'CP', scope: 'integration.mutation.execute',
    description: 'Übernimmt einen unveränderten CP-Entwurf nach Bestätigung im Harness und durch einen anderen CP-Approver.',
    effect: 'write', approval: true,
    input: z.strictObject({ draftId: uuid, operation: cpMutation, fingerprint: z.string().regex(/^[a-f0-9]{64}$/) }),
    output: z.union([syntheticDraft, cpDraftReceipt]),
  },
  design_search: {
    ...read, app: 'DESIGN', scope: 'library.search', description: 'Sucht synthetische Designreferenzen im freigegebenen Projekt.',
    input: z.strictObject({ projectId: uuid, tag: z.string().trim().min(1).max(64), after: uuid.optional() }),
    output: z.strictObject({ ...source, synthetic: z.literal(true), items: z.array(z.strictObject({ id: uuid, revision: z.number().int().positive(),
      label, tags: z.array(z.string().max(64)).max(12) })).max(12), nextCursor: uuid.nullable() }),
  },
  design_tags: {
    ...read, app: 'DESIGN', scope: 'library.tags.read', description: 'Listet freigegebene synthetische Tags und bekannte Aliase.',
    input: z.strictObject({ projectId: uuid, query: z.string().trim().min(1).max(64).optional() }),
    output: z.strictObject({ ...source, synthetic: z.literal(true), tags: z.array(z.strictObject({
      label: z.string().max(64), aliases: z.array(z.string().max(64)).max(8),
    })).max(16) }),
  },
  design_image: {
    ...read, app: 'DESIGN', scope: 'library.asset.read', description: 'Liest die freigegebenen Metadaten einer synthetischen Referenz.',
    input: z.strictObject({ projectId: uuid, assetId: uuid }),
    output: z.strictObject({ ...source, synthetic: z.literal(true), item: z.strictObject({
      id: uuid, label, revision: z.number().int().positive(), tags: z.array(z.string().max(64)).max(12),
    }) }),
  },
  design_similar: {
    ...read, app: 'DESIGN', scope: 'library.similarity.read', description: 'Prüft eine synthetische Ähnlichkeitssuche im freigegebenen Designprojekt.',
    input: z.strictObject({ projectId: uuid, assetId: uuid }),
    output: z.strictObject({ ...source, synthetic: z.literal(true), items: z.array(z.strictObject({
      id: uuid, label, revision: z.number().int().positive(), score: z.number().min(0).max(1),
    })).max(12) }),
  },
  design_briefing: {
    ...read, app: 'DESIGN', scope: 'library.briefing', description: 'Bereitet ein strukturiertes synthetisches Designbriefing zur geprüften Referenz vor.',
    effect: 'draft',
    input: z.strictObject({ projectId: uuid, assetId: uuid, goal: label,
      prefer: z.array(z.string().trim().min(1).max(64)).max(8), avoid: z.array(z.string().trim().min(1).max(64)).max(8) }),
    output: z.strictObject({ ...source, synthetic: z.literal(true), reference: uuid, goal: label,
      prefer: z.array(z.string().max(64)).max(8), avoid: z.array(z.string().max(64)).max(8) }),
  },
  design_import_prepare: {
    ...read, app: 'DESIGN', scope: 'library.import.prepare', description: 'Prüft einen synthetischen Importvorschlag aus einem autorisierten Artefakt.',
    effect: 'draft',
    input: z.strictObject({ projectId: uuid, artifactId: uuid, revision: z.literal(1),
      sha256: z.string().regex(/^[a-f0-9]{64}$/), tags: z.array(label).min(1).max(12) }),
    output: syntheticDraft,
  },
  design_import_review: {
    ...read, app: 'DESIGN', scope: 'library.import.review', description: 'Simuliert die fachliche Freigabe eines bekannten Design-Importentwurfs.',
    effect: 'write', approval: true,
    input: z.strictObject({ projectId: uuid, artifactId: uuid, revision: z.number().int().positive(), tags: z.array(label).min(1).max(12) }),
    output: syntheticDraft,
  },
  home_state: {
    ...read, app: 'HOME', scope: 'entity.read', description: 'Liest Wetter-, Energie- oder Gerätestatus für einen freigegebenen Sensor.',
    dataClass: 'PERSONAL',
    input: z.strictObject({ entity: entityId }),
    output: homeResult,
  },
  home_forecast: {
    ...read, app: 'HOME', scope: 'forecast.read', description: 'Liest die nächsten Stunden einer freigegebenen Wetterentität.',
    dataClass: 'PERSONAL',
    input: z.strictObject({ entity: entityId.refine(value => value.startsWith('weather.')),
      hours: z.number().int().min(1).max(24) }),
    output: z.strictObject({ ...source, entity: entityId, temperatureUnit: z.enum(['°C', '°F']).nullable(),
      forecast: z.array(z.strictObject({ at: timestamp, condition: z.string().regex(/^[a-z-]{1,32}$/).nullable(),
        temperature: z.number().finite().nullable(), precipitationProbability: z.number().min(0).max(100).nullable() })).max(24) }),
  },
  home_light_set: {
    ...read, app: 'HOME', scope: 'light.write', description: 'Schaltet nach Bestätigung ein explizit freigegebenes Licht im HA-Testsystem.',
    effect: 'write', approval: true, dataClass: 'PERSONAL',
    input: z.strictObject({ entity: entityId.refine(value => value.startsWith('light.')), desired: z.enum(['on', 'off']),
      observed: z.enum(['on', 'off']), observedAt: timestamp }),
    output: z.union([syntheticDraft, homeResult]),
  },
  home_light_draft: {
    ...read, app: 'HOME', scope: 'light.review', description: 'Simuliert eine bestätigte, reversible Änderung des Lichtzustands.',
    effect: 'write', approval: true, dataClass: 'PERSONAL',
    input: z.strictObject({ entity: entityId.refine(value => value.startsWith('light.')), desired: z.enum(['on', 'off']),
      observed: z.enum(['on', 'off']) }),
    output: syntheticDraft,
  },
} as const

export type AppOperation = keyof typeof operations
export function isAppOperation(value: string): value is AppOperation {
  return Object.hasOwn(operations, value)
}

export const appScopes = (type: AppType) => type === 'GENERIC' ? ['health.read'] : [...new Set(Object.values(operations).filter(operation => operation.app === type)
  .map(operation => operation.scope))]
export const hasWireOperation = (name: AppOperation) =>
  isTradingTool(name) || name === 'design_library_metadata' || name === 'design_library_search' || name === 'design_tag_draft' || name === 'design_import_manifest' ||
  name === 'cp_daily_briefing' || name === 'cp_project_status' || name === 'cp_customer_search' || name === 'cp_own_tasks' || name === 'cp_team_tasks' ||
  name === 'cp_own_calendar' || name === 'cp_company_calendar' || name === 'cp_projects' || name === 'home_state' || name === 'home_forecast' ||
  isCpDraft(name) || name === 'cp_project_commit' || name === 'home_light_set'

export const cpDraftTools = ['cp_customer_draft', 'cp_project_draft', 'cp_task_draft', 'cp_measurement_draft'] as const
export type CpDraftTool = typeof cpDraftTools[number]
export function isCpDraft(name: AppOperation): name is CpDraftTool {
  return cpDraftTools.some(value => value === name)
}

export const testOnlyOperation = (name: AppOperation) => isCpDraft(name) || name === 'cp_project_commit' || name === 'home_light_set'
