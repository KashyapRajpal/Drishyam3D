import { useLayoutEffect, useRef, useState } from 'react'
import { createStableFunctions } from '../lib/stableFunctions.js'

/**
 * Returns an object with the same keys as `fns` whose function values never
 * change identity. Keys are fixed by the first render. Calls go to the callbacks
 * from the latest committed render.
 */
export function useStableFunctions(fns) {
  const latestRef = useRef(fns)
  useLayoutEffect(() => {
    latestRef.current = fns
  })
  const [stable] = useState(() => createStableFunctions(fns, latestRef))
  return stable
}
