import { z } from 'zod'
import type { AssistantProfilePolicy, Role } from '@ai-harness/shared'
import { isAppOperation, operations, type AppOperation } from '../integrations/catalog.js'
import { runBindings } from '../integrations/policy.js'

const args = z.strictObject({ reference: z.enum(['demo-a', 'demo-b']) })
const result = z.strictObject({ reference: z.enum(['demo-a', 'demo-b']),
  status: z.enum(['offen', 'fertig', 'entwurf', 'abgelehnt']), synthetic: z.literal(true) })
const base = { version: 1, input: args, output: result, sensitivity: 'synthetic', timeoutMs: 1000,
  roles: ['USER', 'ADMIN'] as Role[], agents: ['hermes'], idempotency: 'run-call' }
const demo = {
  demo_status: { ...base, description: 'Liest den Status einer synthetischen Demo-Aufgabe.', operation: 'read', approval: false },
  demo_draft: { ...base, description: 'Erzeugt einen simulierten Entwurf nach Benutzerfreigabe.', operation: 'draft', approval: true },
} as const
type DemoName = keyof typeof demo
const appTools = Object.fromEntries(Object.entries(operations).map(([name, value]) => [name, {
  ...base, ...value, sensitivity: value.dataClass, operation: value.effect,
}])) as Record<AppOperation, typeof base & (typeof operations)[AppOperation] & { operation: 'read' | 'draft' | 'write' }>

export const tools = { ...demo, ...appTools }
export type ToolName = DemoName | AppOperation
export const toolNames = Object.keys(tools) as [ToolName, ...ToolName[]]

export function toolsForRun(configured: ToolName[], bindings: unknown, policy?: AssistantProfilePolicy) {
  const available = runBindings(bindings)
  if (policy?.toolCalls === 0) return []
  return configured.filter(name => (!policy?.tools || policy.tools.includes(name)) &&
    (isAppOperation(name) ? Object.hasOwn(available, name) : !Object.keys(available).length)).slice(0, 8)
}
export const isTool = (value: string): value is ToolName => Object.hasOwn(tools, value)
export function toolSchema(name: ToolName) {
  const tool = tools[name]
  return { type: 'function', function: {
    name, description: tool.description, parameters: z.toJSONSchema(tool.input),
  } }
}
export function toolResult(name: DemoName, input: unknown, denied = false) {
  const { reference } = args.parse(input)
  return result.parse({ reference, synthetic: true, status: denied ? 'abgelehnt' :
    name === 'demo_draft' ? 'entwurf' : reference === 'demo-a' ? 'offen' : 'fertig' })
}
