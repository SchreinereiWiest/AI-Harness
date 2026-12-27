import { createHash } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import type { Request, Response } from 'express'
import type { User } from '@ai-harness/shared'
import { ApiError } from './errors.js'

export function snapshotStreams(interval: number) {
  const connections = new Map<string, number>()
  return async function stream<T>(req: Request, res: Response, user: User, resolve: () => Promise<User | undefined>,
    read: () => Promise<T>, initial: T, stopping: () => boolean, complete: (value: T) => boolean = () => false) {
    const count = connections.get(user.id) ?? 0
    if (count >= 3 || (!count && connections.size >= 96)) throw new ApiError(429, 'STREAM_LIMIT', 'Too many open streams.')
    const close = new AbortController()
    res.on('close', () => close.abort())
    connections.set(user.id, count + 1)
    let last = req.get('Last-Event-ID')
    let lastWrite = Date.now()
    const deadline = lastWrite + 50_000
    res.set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' })
    res.flushHeaders()
    try {
      let value = initial
      while (!close.signal.aborted && !stopping() && Date.now() < deadline) {
        const current = await resolve()
        if (current?.id !== user.id || current.role !== user.role || close.signal.aborted) break
        const payload = JSON.stringify(value)
        const revision = createHash('sha256').update(payload).digest('hex')
        if (revision !== last) {
          if (!res.write(`id: ${revision}\nevent: snapshot\ndata: ${payload}\n\n`)) break
          last = revision
          lastWrite = Date.now()
        } else if (Date.now() - lastWrite >= 12_000) {
          if (!res.write(': keepalive\n\n')) break
          lastWrite = Date.now()
        }
        if (complete(value)) break
        await wait(interval, undefined, { signal: close.signal })
        value = await read()
      }
    } catch {
      // Clients recover with an authenticated snapshot. Disconnects leave execution untouched.
    } finally {
      const remaining = (connections.get(user.id) ?? 1) - 1
      if (remaining > 0) connections.set(user.id, remaining)
      else connections.delete(user.id)
      res.end()
    }
  }
}
