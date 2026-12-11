/**
 * Stable callback wrappers. Each wrapper keeps its identity forever and forwards
 * to whatever function `latestRef.current` holds at call time, so a consumer that
 * memoises on the wrappers never sees a stale closure and never churns.
 *
 * `latestRef` is any `{ current }` object; the React hook keeps it pointed at the
 * most recently committed callbacks (see hooks/useStableFunctions.js).
 */
export function createStableFunctions(fns, latestRef) {
  const stable = {}
  for (const key of Object.keys(fns)) {
    stable[key] = (...args) => latestRef.current[key](...args)
  }
  return stable
}
