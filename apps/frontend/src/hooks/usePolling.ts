import { useEffect, useState } from 'react'

export function usePolling<T>(load: (signal: AbortSignal) => Promise<T>, intervalMs: number) {
  const [data, setData] = useState<T>()
  const [error, setError] = useState<{ cause: unknown }>()
  const [loading, setLoading] = useState(true)
  const [generation, setGeneration] = useState(0)

  useEffect(() => {
    let active: AbortController | undefined
    let timer: ReturnType<typeof setTimeout> | undefined

    function stop() {
      active?.abort()
      clearTimeout(timer)
    }

    function refresh() {
      stop()
      if (document.visibilityState === 'hidden') {
        setLoading(false)
        return
      }
      const controller = new AbortController()
      active = controller
      setLoading(true)
      void load(controller.signal).then(
        (result) => {
          if (controller.signal.aborted) return
          setData(result)
          setError(undefined)
        },
        (cause: unknown) => {
          if (!controller.signal.aborted) setError({ cause })
        },
      ).finally(() => {
        if (controller.signal.aborted) return
        setLoading(false)
        timer = setTimeout(refresh, intervalMs)
      })
    }

    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('online', refresh)
    window.addEventListener('offline', stop)
    refresh()
    return () => {
      stop()
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('online', refresh)
      window.removeEventListener('offline', stop)
    }
  }, [load, intervalMs, generation])

  return { data, error, loading, refresh: () => setGeneration((value) => value + 1) }
}
