import { useEffect, useState } from 'react'
import type { JobResult, JobStatus } from '@ai-harness/shared'
import { api } from '../api'

const activeStates = ['QUEUED', 'WAITING_RESOURCES', 'RUNNING', 'CANCEL_REQUESTED']

export function activeJob(status: JobStatus) {
  return activeStates.includes(status)
}

export function useJobStream(id: string | null) {
  const [snapshot, setSnapshot] = useState<JobResult>()
  const [issue, setIssue] = useState<{ id: string; error: unknown }>()

  useEffect(() => {
    if (!id) return
    const controller = new AbortController()
    let source: EventSource | undefined
    let restored = false

    function accept(result: JobResult) {
      if (controller.signal.aborted) return
      setSnapshot((previous) => previous?.job.id === result.job.id && previous.revision > result.revision ? previous : result)
      setIssue(undefined)
      if (!activeJob(result.job.status)) source?.close()
    }

    async function read() {
      try {
        const current = await api.jobResult(id!, controller.signal)
        accept(current)
        return activeJob(current.job.status)
      } catch (error) {
        if (!controller.signal.aborted) setIssue({ id: id!, error })
        return false
      }
    }

    void read().then((active) => {
      if (!active || controller.signal.aborted) return
      source = new EventSource(api.jobStream(id))
      for (const event of ['status', 'delta', 'final', 'failed']) {
        source.addEventListener(event, (message: MessageEvent<string>) => {
          try {
            accept(JSON.parse(message.data) as JobResult)
          } catch {
            void read()
          }
        })
      }
      source.onopen = () => { restored = false }
      source.onerror = () => {
        if (restored) return
        restored = true
        void read().then((running) => { if (!running) source?.close() })
      }
    })
    return () => { controller.abort(); source?.close() }
  }, [id])

  return {
    result: snapshot?.job.id === id ? snapshot : undefined,
    error: issue?.id === id ? issue.error : undefined,
    refresh: (result?: JobResult) => { if (result?.job.id === id) setSnapshot(result) },
  }
}
