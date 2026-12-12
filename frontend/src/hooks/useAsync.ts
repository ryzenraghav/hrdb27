import { useCallback, useEffect, useState, type DependencyList } from 'react'

// A custom hook: loads data and tracks loading / error for you.
// Usage:  const { data, loading, error, reload } = useAsync((signal) => listContacts({}, signal), [])
// The signal is aborted when the inputs change or the page closes, so a slow old request is
// cancelled instead of overwriting newer results.
export function useAsync<T>(fn: (signal: AbortSignal) => Promise<T>, deps: DependencyList) {
  const [data, setData] = useState<T | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const run = useCallback(fn, deps)

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    run(controller.signal)
      .then((d) => !controller.signal.aborted && setData(d))
      .catch((e: Error) => !controller.signal.aborted && setError(e.message))
      .finally(() => !controller.signal.aborted && setLoading(false))
    return () => controller.abort()
  }, [run, tick])

  const reload = useCallback(() => setTick((t) => t + 1), [])
  return { data, loading, error, reload, setData }
}
