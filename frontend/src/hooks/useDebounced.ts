import { useEffect, useState } from 'react'

/** Waits until the user stops typing for `ms` before updating (so we don't search on every key). */
export function useDebounced<T>(value: T, ms = 300): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}
