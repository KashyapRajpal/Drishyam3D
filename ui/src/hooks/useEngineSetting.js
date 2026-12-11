import { useEffect } from 'react'

/**
 * Pushes `value` to `engine[method](value)` once an engine exists and again
 * whenever the value (or any extraDeps) changes. extraDeps is for state that
 * should re-push the value (e.g. a newly loaded splat scene).
 */
export function useEngineSetting(engineRef, engineReady, method, value, extraDeps = []) {
  useEffect(() => {
    if (!engineReady || !engineRef.current) return
    engineRef.current[method]?.(value)
  }, [engineReady, value, ...extraDeps])
}
