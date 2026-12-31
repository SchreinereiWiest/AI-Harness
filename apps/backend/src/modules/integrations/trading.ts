import { z } from 'zod'
import { tradingScopes } from '../security/pairing/trading-protocol.js'

const uuid = z.uuid()
const stamp = z.iso.datetime()
const text = z.string().max(512)
const decimal = z.string().max(48).regex(/^-?\d+(?:\.\d+)?$/)
const currency = z.string().regex(/^[A-Z]{3}$/)
const count = z.number().int().nonnegative()
const instrument = z.object({ id: uuid, name: text, ticker: text, currency })
const marketInstrument = instrument.extend({ exchange: text.nullable(), kind: text })
const portfolio = z.object({ id: uuid, name: text, currency })
const quote = z.discriminatedUnion('status', [
  z.object({ status: z.literal('unavailable'), reason: z.enum(['MISSING_REFERENCE', 'FUTURE_REFERENCE', 'INVALID_REFERENCE']) }),
  z.object({ status: z.enum(['recorded', 'stale']), source: z.literal('manual'), price: decimal, currency, observedAt: stamp,
    ageSeconds: count, timing: z.literal('manual-observation') }),
])
const basis = z.object({ currency, market: text, observedOn: z.iso.date() })
const page = <S extends z.ZodType>(item: S) => z.object({ items: z.array(item).max(20), nextAfter: uuid.nullable() })
const paging = z.strictObject({ after: uuid.optional() })
const resourcePage = paging.extend({ id: uuid })
const resource = z.strictObject({ id: uuid })
const source = { retrievedAt: stamp, synthetic: z.literal(false) }

function tool<I extends z.ZodType, O extends z.ZodType>(scope: z.infer<typeof tradingScopes>, id: string, path: string, description: string,
  input: I, data: O, paginated = false) {
  return { app: 'TRADING' as const, effect: 'read' as const, version: 1, dataClass: scope === 'portfolio.read' ? 'CONFIDENTIAL' as const : 'PERSONAL' as const,
    approval: false as const, scope, id, path, description, input, data, paginated, output: z.strictObject({ ...source, data }) }
}

export const tradingTools = {
  trading_watchlists: tool('watchlist.read', 'list_watchlists', '/watchlists', 'Listet freigegebene Watchlists.',
    paging, page(z.object({ id: uuid, name: text, revision: count })), true),
  trading_watchlist_entries: tool('watchlist.read', 'list_watchlist_entries', '/watchlists/{id}/entries',
    'Liest die Einträge einer freigegebenen Watchlist.', resourcePage, page(instrument.extend({ position: count, priority: text })), true),
  trading_instruments: tool('market.reference.read', 'list_instruments', '/instruments', 'Listet freigegebene Instrumente.',
    paging, page(marketInstrument), true),
  trading_reference_quote: tool('market.reference.read', 'get_reference_quote', '/instruments/{id}/reference',
    'Liest den manuell erfassten Referenzkurs mit Erfassungszeit, Alter und Status.', resource, z.object({ instrument: marketInstrument, quote })),
  trading_portfolios: tool('portfolio.read', 'list_portfolios', '/portfolios', 'Listet freigegebene Depots.',
    paging, page(portfolio), true),
  trading_portfolio_positions: tool('portfolio.read', 'get_portfolio_positions', '/portfolios/{id}/positions',
    'Liest Depotpositionen und Bewertung anhand der hinterlegten Referenzkurse.', resourcePage, page(instrument.extend({
      quantity: decimal, costBasis: z.array(z.object({ amount: decimal, currency })).max(32), quote, marketValue: decimal.nullable(),
    })).extend({ portfolio, summary: z.object({ positionCount: count, valuedPositions: count, oldestReference: stamp.nullable(),
      newestReference: stamp.nullable(), costBasis: decimal.nullable(), marketValue: decimal.nullable(), realized: decimal.nullable(),
      unrealized: decimal.nullable(), valuationFreshness: z.enum(['recorded', 'stale', 'unavailable']), currency }) }), true),
  trading_analysis: tool('research.read', 'get_saved_analysis', '/instruments/{id}/analysis', 'Liest die gespeicherte Analyse eines Instruments.',
    resource, z.object({ id: uuid, version: count, updatedAt: stamp, analysisDate: z.iso.date(), observationStatus: text, basis })),
  trading_strategies: tool('research.read', 'list_saved_strategies', '/instruments/{id}/strategies', 'Listet gespeicherte Handelsstrategien.',
    resourcePage, page(z.object({ id: uuid, version: count, updatedAt: stamp, title: text, status: text, horizon: text, basis })), true),
  trading_notes: tool('research.read', 'list_research_notes', '/instruments/{id}/notes', 'Listet freigegebene Research-Notizen.',
    resourcePage, page(z.object({ id: uuid, version: count, updatedAt: stamp, title: text, body: z.string().max(4000) })), true),
} as const
export type TradingTool = keyof typeof tradingTools
export const isTradingTool = (name: string): name is TradingTool => Object.hasOwn(tradingTools, name)
