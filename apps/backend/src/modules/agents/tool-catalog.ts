import { z } from 'zod'
import type { Role } from '@ai-harness/shared'

const args = z.strictObject({ reference: z.enum(['demo-a', 'demo-b']) })
const result = z.strictObject({ reference: z.enum(['demo-a', 'demo-b']),
  status: z.enum(['offen', 'fertig', 'entwurf', 'abgelehnt']), synthetic: z.literal(true) })
const base = { version: 1, input: args, output: result, sensitivity: 'synthetic', timeoutMs: 1000,
  roles: ['USER', 'ADMIN'] as Role[], agents: ['hermes'], idempotency: 'run-call' }
export const tools = {
  demo_status: { ...base, description: 'Liest den Status einer synthetischen Demo-Aufgabe.', operation: 'read', approval: false },
  demo_draft: { ...base, description: 'Erzeugt einen simulierten Entwurf nach Benutzerfreigabe.', operation: 'draft', approval: true },
} as const
export type ToolName = keyof typeof tools
export const isTool = (value: string): value is ToolName => Object.hasOwn(tools, value)
export function toolSchema(name: ToolName) {
  const tool = tools[name]
  return { type: 'function', function: {
    name, description: tool.description, parameters: z.toJSONSchema(tool.input),
  } }
}
export function toolResult(name: ToolName, input: z.infer<typeof args>, denied = false) {
  return result.parse({ reference: input.reference, synthetic: true, status: denied ? 'abgelehnt' :
    name === 'demo_draft' ? 'entwurf' : input.reference === 'demo-a' ? 'offen' : 'fertig' })
}
