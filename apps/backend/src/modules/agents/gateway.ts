import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { TLSSocket } from 'node:tls'
import express, { type Request } from 'express'
import { rateLimit } from 'express-rate-limit'
import { z } from 'zod'
import type { AgentMessage, AgentModelRequest, AgentToolCall } from '@ai-harness/shared'
import type { Database } from '../../db/client.js'
import { ApiError } from '../../http/errors.js'
import { log } from '../../logging.js'
import { inferenceConfiguration } from '../compute/registry.js'
import { createJobStore, json, terminal } from '../inference/store.js'
import { maxOutput, parseScheduledInference, readInferenceConfig } from '../inference/validation.js'
import { delegation, equalSecret, type AgentConfig } from './config.js'
import { active, absent, audit, fingerprint, locked, runDetails, type Run } from './store.js'
import { isTool, tools, toolResult, toolSchema } from './tool-catalog.js'

const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const call = z.object({ id: identifier, type: z.literal('function'), function: z.object({
  name: identifier, arguments: z.string().max(2048),
}) })
const message = z.strictObject({ role: z.enum(['system', 'user', 'assistant', 'tool']), content: z.string().max(49152).nullable(),
  tool_call_id: identifier.optional(), tool_calls: z.array(call).min(1).max(4).optional() })
const openAI = z.strictObject({
  model: z.string().max(256), messages: z.array(message).min(1).max(48),
  stream: z.boolean().default(false), stream_options: z.strictObject({ include_usage: z.boolean() }).optional(),
  max_tokens: z.number().int().positive().max(65536).optional(),
  max_completion_tokens: z.number().int().positive().max(65536).optional(),
  tools: z.array(z.object({ type: z.literal('function'), function: z.object({ name: identifier }) })).max(2).default([]),
  tool_choice: z.enum(['auto', 'none']).optional(),
  temperature: z.number().min(0).max(2).optional(),
})
const invalid = () => new ApiError(400, 'INVALID_AGENT_MODEL_INPUT', 'Unsupported service model or tool input.')
const busy = () => new ApiError(429, 'AGENT_CALLBACK_LIMIT', 'The agent callback limit was reached.')
const unavailable = () => new ApiError(503, 'AGENT_GATEWAY_UNAVAILABLE', 'The agent gateway is unavailable.')

function denied(requestId: string, category: 'tls' | 'browser' | 'bearer' | 'delegation' | 'policy') {
  log('info', 'agent_gateway_denied', { requestId, status: 403, category })
  return new ApiError(403, 'AGENT_DELEGATION_DENIED', 'The service delegation is unavailable.')
}

function header(req: Request, name: string) {
  const values = req.headersDistinct[name]
  return values?.length === 1 ? values[0] : undefined
}

function modelFailure(reason: string | null) {
  if (reason === 'QUEUE_TIMEOUT') return new ApiError(504, 'AGENT_MODEL_QUEUE_TIMEOUT', 'The model admission deadline expired.')
  if (reason === 'AGENT_CALLBACK_TIMEOUT' || reason?.startsWith('PROVIDER_') && reason.endsWith('TIMEOUT')) {
    return new ApiError(504, 'AGENT_MODEL_TIMEOUT', 'The model execution deadline expired.')
  }
  if (reason === 'CANCELLED_BY_USER' || reason === 'AGENT_RUN_TIMEOUT') {
    return new ApiError(409, 'AGENT_MODEL_CANCELLED', 'The scheduled model request was cancelled.')
  }
  return new ApiError(502, 'AGENT_MODEL_FAILED', 'The scheduled model request failed.')
}

function validateCall(value: z.infer<typeof call>, known: Map<string, AgentToolCall>) {
  const match = known.get(value.id)
  if (!match || match.name !== value.function.name || !isTool(match.name)) throw invalid()
  let args: unknown
  try { args = JSON.parse(value.function.arguments) } catch { throw invalid() }
  const parsed = tools[match.name].input.safeParse(args)
  if (!parsed.success || fingerprint(parsed.data) !== fingerprint(match.arguments)) throw invalid()
  return match
}

export function createAgentGateway(db: Database, config: AgentConfig, accepting: () => boolean, stopping: () => boolean) {
  const router = express.Router()
  const jobs = createJobStore(db, readInferenceConfig())
  let callbacks = 0

  async function authorized(runId: string, token: string | undefined, requestId: string, tx: Pick<Database, 'agentRun'>) {
    const row = await tx.agentRun.findUnique({ where: { id: runId }, include: runDetails })
    if (!row || !row.session.agent.enabled || row.agentVersion !== row.session.agent.version ||
        row.profile !== config.signature || !row.dispatchAt || row.deadline <= new Date() ||
        !active.includes(row.status) || row.status === 'CANCEL_REQUESTED' ||
        !equalSecret(token, delegation(config, row.id, row.session.ownerId, row.deadline))) throw denied(requestId, 'delegation')
    return row
  }

  const authorize: express.RequestHandler = (req, res, next) => {
    const requestId = res.locals.requestId
    // Eine TCP-Weiterleitung ändert weder diesen TLS-Socket noch die S2S-Identität.
    if (!(req.socket instanceof TLSSocket) || !req.socket.encrypted) throw denied(requestId, 'tls')
    if (req.headersDistinct.origin || req.headersDistinct.cookie) throw denied(requestId, 'browser')
    if (!equalSecret(header(req, 'authorization'), 'Bearer ' + config.gatewayToken)) throw denied(requestId, 'bearer')
    if (!accepting()) throw unavailable()
    next()
  }
  const serviceOnly = [authorize, rateLimit({ windowMs: 60000, limit: 180, keyGenerator: () => 'hermes', standardHeaders: 'draft-8',
    legacyHeaders: false, handler: (_req, _res, next) => next(busy()) }), express.json({ limit: '128kb' })]

  // Eigene S2S-Route. Die Run-Delegation wird vom ausdrücklich verifizierten Node-Adapter weitergereicht.
  router.post('/v1/chat/completions', ...serviceOnly, async (req, res) => {
    const requestId = res.locals.requestId
    const runId = z.uuid().safeParse(header(req, 'x-harness-run'))
    const key = identifier.safeParse(header(req, 'idempotency-key'))
    const parsed = openAI.safeParse(req.body)
    if (!runId.success || !key.success || !parsed.success) throw invalid()
    const { data } = parsed
    if (data.model !== config.alias || data.tools.some(({ function: tool }) => !isTool(tool.name) || !config.tools.includes(tool.name)) ||
        new Set(data.tools.map((tool) => tool.function.name)).size !== data.tools.length ||
        (data.max_tokens && data.max_completion_tokens)) throw invalid()
    const callbackToken = header(req, 'x-harness-delegation')
    const hash = fingerprint(data)
    if (callbacks >= 8) throw busy()
    callbacks++
    const abort = new AbortController()
    res.on('close', () => abort.abort())
    try {
      const job = await locked(db, async (tx) => {
        const run = await authorized(runId.data, callbackToken, requestId, tx)
        const modelSteps = run.steps.filter((step) => step.kind === 'MODEL')
        const previous = modelSteps.find((step) => step.key === 'model:' + key.data)
        if (previous) {
          if (previous.fingerprint !== hash || !previous.jobId) throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'The request key was already used.')
          return tx.inferenceJob.findUniqueOrThrow({ where: { id: previous.jobId } })
        }
        if (modelSteps.length >= config.modelCalls || modelSteps.some((step) => step.fingerprint === hash ||
            step.job?.status !== 'SUCCEEDED') || run.steps.some((step) => step.state === 'PENDING')) throw busy()
        const previousJobs = await tx.inferenceJob.findMany({ where: { agentStep: { runId: run.id }, status: 'SUCCEEDED' },
          select: { toolCalls: true } })
        const known = new Map(previousJobs.flatMap((entry) => (entry.toolCalls ?? []) as unknown as AgentToolCall[])
          .map((entry) => [entry.id, entry]))
        const seen = new Set<string>()
        const completed = new Set<string>()
        const messages = data.messages.map((entry): AgentMessage => {
          if (entry.role === 'tool') {
            const id = entry.tool_call_id
            const step = id && run.steps.find((value) => value.key === 'tool:' + id)
            if (!id || !seen.has(id) || completed.has(id) || !step || !step.result ||
                !['COMPLETED', 'DENIED'].includes(step.state) || entry.tool_calls) throw invalid()
            completed.add(id)
            // Tool-Inhalte kommen aus der geprüften Harness-Ausgabe.
            return { role: 'tool', callId: id, name: step.name, content: JSON.stringify(step.result) }
          }
          if (entry.tool_call_id) throw invalid()
          if (entry.tool_calls) {
            if (entry.role !== 'assistant') throw invalid()
            const calls = entry.tool_calls.map((value) => {
              if (seen.has(value.id)) throw invalid()
              seen.add(value.id)
              return validateCall(value, known)
            })
            return { role: 'assistant', calls, content: entry.content ?? '' }
          }
          if (!entry.content) throw invalid()
          return { role: entry.role, content: entry.content }
        })
        if (seen.size !== completed.size || !['tool', 'user'].includes(messages.at(-1)?.role ?? '')) throw invalid()
        const node = await tx.computeNode.findUnique({ where: { id: config.model.nodeId } })
        const policy = node && inferenceConfiguration(node).models.find((value) =>
          value.name === config.model.name && value.digest === config.model.digest && value.kinds.includes('CHAT'))
        const enabledTools = data.tool_choice === 'none' ? [] : data.tools.map((tool) => tool.function.name)
        if (!node?.enabled || !node.inferenceEnabled || node.inferenceDrain || !policy?.agent || policy.maxContext < config.context ||
            (enabledTools.length && !policy.agentTools) || (config.thinking && !policy.thinking)) throw denied(requestId, 'policy')
        const context = config.context
        const outputTokens = Math.min(maxOutput(policy), config.output, config.totalOutput - modelSteps.length * config.output,
          data.max_tokens ?? data.max_completion_tokens ?? config.output)
        if (outputTokens < 1) throw busy()
        const input = parseScheduledInference({ kind: 'CHAT', routing: 'MANUAL', agent: true, model: config.model,
          messages, contextTokens: context, outputTokens, thinking: config.thinking, tools: enabledTools }) as AgentModelRequest
        if (Buffer.byteLength(JSON.stringify(messages)) + outputTokens +
            Buffer.byteLength(JSON.stringify(enabledTools.filter(isTool).map(toolSchema))) > context) throw invalid()
        const now = Date.now()
        const runUntil = new Date(Math.min(now + config.callbackMs, run.deadline.getTime() - 3000))
        const waitingUntil = new Date(runUntil.getTime() - 5000)
        const child = await jobs.enqueueAgent(tx, run.session.ownerId, randomUUID(), input, { waitingUntil, runUntil })
        await tx.agentStep.create({ data: { runId: run.id, key: 'model:' + key.data, kind: 'MODEL',
          name: config.model.name, version: 1, fingerprint: hash, state: 'QUEUED', jobId: child.id } })
        await tx.agentRun.update({ where: { id: run.id }, data: {
          status: 'RUNNING', revision: { increment: 1 }, events: audit(run, 'MODEL_QUEUED'),
        } })
        return child
      })
      const completion = 'chatcmpl-' + job.id
      const usage = (row: typeof job) => {
        const measured = row.usage as { promptTokens?: number; outputTokens?: number } | null
        return measured?.promptTokens != null && measured.outputTokens != null ? {
          prompt_tokens: measured.promptTokens, completion_tokens: measured.outputTokens,
          total_tokens: measured.promptTokens + measured.outputTokens,
        } : null
      }
      const toolCalls = (row: typeof job) => ((row.toolCalls ?? []) as unknown as AgentToolCall[]).map((value) => ({
        id: value.id, type: 'function', function: { name: value.name, arguments: JSON.stringify(value.arguments) },
      }))
      let row = job
      let length = 0
      let keepaliveAt = Date.now() + 5000
      const created = Math.floor(job.createdAt.getTime() / 1000)
      function frame(choices: object[], extra?: object) {
        return res.write('data: ' + JSON.stringify({ id: completion, object: 'chat.completion.chunk',
          created, model: data.model, choices, ...extra }) + '\n\n')
      }
      if (data.stream) {
        res.set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no', 'Cache-Control': 'no-store, no-transform' })
        res.flushHeaders()
        frame([{ index: 0, delta: { role: 'assistant' }, finish_reason: null }])
      }
      const deadline = job.runUntil?.getTime() ?? job.createdAt.getTime() + config.callbackMs
      while (!res.destroyed) {
        if (stopping()) throw unavailable()
        if (row.status !== 'SUCCEEDED' && terminal(row.status)) throw modelFailure(row.reason)
        await authorized(runId.data, callbackToken, requestId, db)
        if (row.status === 'SUCCEEDED') {
          const calls = toolCalls(row)
          const finish = calls.length ? 'tool_calls' : (row.usage as { finishReason?: string } | null)?.finishReason === 'length' ? 'length' : 'stop'
          if (data.stream) {
            if (row.text && row.text.length > length) frame([{ index: 0, delta: { content: row.text.slice(length) }, finish_reason: null }])
            if (calls.length) frame([{ index: 0, delta: { tool_calls: calls.map((value, index) => ({ index, ...value })) },
              finish_reason: null }])
            frame([{ index: 0, delta: {}, finish_reason: finish }])
            if (data.stream_options?.include_usage) frame([], { usage: usage(row) })
            res.end('data: [DONE]\n\n')
          } else {
            res.json({ id: completion, object: 'chat.completion', created, model: data.model,
              choices: [{ index: 0, message: { role: 'assistant', content: row.text, ...(calls.length ? { tool_calls: calls } : {}) },
                finish_reason: finish }], usage: usage(row) })
          }
          return
        }
        const now = Date.now()
        if (now >= row.waitingUntil.getTime() && (row.status === 'QUEUED' || row.status === 'WAITING_RESOURCES')) {
          await jobs.expire()
          row = await db.inferenceJob.findUniqueOrThrow({ where: { id: job.id } })
          continue
        }
        if (now >= deadline) throw modelFailure('AGENT_CALLBACK_TIMEOUT')
        if (data.stream && now >= keepaliveAt) {
          if (!res.write(': keepalive\n\n')) {
            res.end()
            return
          }
          keepaliveAt = now + 5000
        }
        if (data.stream && row.text && row.text.length > length) {
          if (!frame([{ index: 0, delta: { content: row.text.slice(length) }, finish_reason: null }])) {
            res.end()
            return
          }
          length = row.text.length
        }
        await wait(300, undefined, { signal: abort.signal })
        row = await db.inferenceJob.findUniqueOrThrow({ where: { id: job.id } })
      }
    } catch (error) {
      if (!res.destroyed && !res.headersSent) throw error
      if (!res.destroyed) res.end('data: ' + JSON.stringify({ error: {
        message: 'The scheduled model request stopped.',
        code: error instanceof ApiError ? error.code.toLowerCase() : 'agent_model_failed',
      } }) + '\n\n')
    } finally {
      callbacks--
    }
  })

  router.post('/tools/:name', ...serviceOnly, async (req, res) => {
    const requestId = res.locals.requestId
    const runId = z.uuid().safeParse(header(req, 'x-harness-run'))
    const key = identifier.safeParse(header(req, 'idempotency-key'))
    const name = req.params.name
    if (!runId.success || !key.success) throw denied(requestId, 'delegation')
    if (typeof name !== 'string' || !isTool(name) || !config.tools.includes(name)) throw denied(requestId, 'policy')
    const tool = tools[name]
    const parsed = tool.input.safeParse(req.body)
    if (!parsed.success) throw invalid()
    const hash = fingerprint([name, tool.version, parsed.data])
    const result = await locked(db, async (tx) => {
      const run = await authorized(runId.data, header(req, 'x-harness-delegation'), requestId, tx)
      const owner = await tx.user.findUniqueOrThrow({ where: { id: run.session.ownerId }, select: { role: true } })
      if (!tool.roles.includes(owner.role) || !tool.agents.includes(run.session.agentId)) throw denied(requestId, 'policy')
      const previous = run.steps.find((step) => step.key === 'tool:' + key.data)
      if (previous) {
        if (previous.fingerprint !== hash) throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'The tool arguments changed.')
        if (previous.approval?.state === 'PENDING' && previous.approval.expiresAt > new Date()) {
          return { state: 'PENDING', stepId: previous.id }
        }
        if (previous.result) return previous.result
        const allowed = previous.approval?.state === 'APPROVED' && previous.approval.fingerprint === hash &&
          previous.approval.expiresAt > new Date()
        const output = toolResult(name, parsed.data, !allowed)
        if (previous.approval?.state === 'PENDING') {
          await tx.agentApproval.update({ where: { stepId: previous.id }, data: { state: 'EXPIRED' } })
        }
        await tx.agentStep.update({ where: { id: previous.id }, data: { state: allowed ? 'COMPLETED' : 'DENIED', result: json(output) } })
        await tx.agentRun.update({ where: { id: run.id }, data: { status: 'RUNNING',
          revision: { increment: 1 }, events: audit(run, allowed ? 'TOOL_COMPLETED' : 'TOOL_DENIED') } })
        return output
      }
      if (run.steps.filter((step) => step.kind === 'TOOL').length >= config.toolCalls ||
          run.steps.some((step) => step.state === 'PENDING')) throw busy()
      const modelJobs = await tx.inferenceJob.findMany({ where: { agentStep: { runId: run.id }, status: 'SUCCEEDED' },
        select: { toolCalls: true } })
      const authorizedCall = modelJobs.flatMap((entry) => (entry.toolCalls ?? []) as unknown as AgentToolCall[])
        .find((entry) => entry.id === key.data && entry.name === name)
      if (!authorizedCall || fingerprint(authorizedCall.arguments) !== fingerprint(parsed.data)) throw denied(requestId, 'policy')
      const output = tool.approval ? null : toolResult(name, parsed.data)
      const step = await tx.agentStep.create({ data: { runId: run.id, key: 'tool:' + key.data, kind: 'TOOL', name,
        version: tool.version, fingerprint: hash, state: tool.approval ? 'PENDING' : 'COMPLETED',
        arguments: json(parsed.data), ...(output ? { result: json(output) } : {}),
        ...(tool.approval ? { approval: { create: { state: 'PENDING', fingerprint: hash,
          expiresAt: new Date(Math.min(Date.now() + 120000, run.deadline.getTime())) } } } : {}),
      } })
      await tx.agentRun.update({ where: { id: run.id }, data: { status: tool.approval ? 'WAITING_FOR_APPROVAL' : 'RUNNING',
        revision: { increment: 1 }, events: audit(run, tool.approval ? 'TOOL_APPROVAL' : 'TOOL_COMPLETED') } })
      return output ?? { state: 'PENDING', stepId: step.id }
    })
    res.status(result && typeof result === 'object' && 'state' in result ? 202 : 200).json(result)
  })
  return router
}

export function approveTool(db: Database, runId: string, stepId: string, owner: string, accept: boolean) {
  return locked(db, async (tx) => {
    const row: Run | null = await tx.agentRun.findFirst({ where: { id: runId, session: { ownerId: owner } }, include: runDetails })
    const step = row?.steps.find((value) => value.id === stepId)
    if (!row || !step?.approval) throw absent()
    if (step.approval.state === (accept ? 'APPROVED' : 'DENIED')) return row
    if (row.status !== 'WAITING_FOR_APPROVAL' || row.deadline <= new Date() || step.approval.state !== 'PENDING' ||
        step.approval.expiresAt <= new Date()) throw new ApiError(409, 'AGENT_APPROVAL_EXPIRED', 'The approval is no longer pending.')
    await tx.agentApproval.update({ where: { stepId }, data: {
      state: accept ? 'APPROVED' : 'DENIED', decidedAt: new Date(), decidedBy: owner,
    } })
    return tx.agentRun.update({ where: { id: runId }, data: {
      status: 'WAITING_FOR_TOOL', revision: { increment: 1 }, events: audit(row, accept ? 'TOOL_APPROVED' : 'TOOL_DENIED'),
    }, include: runDetails })
  })
}
