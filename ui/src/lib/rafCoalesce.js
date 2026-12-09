/**
 * Runs `apply` at most once per frame, with the latest pushed value. Controls
 * that push to the engine on every slider tick use it so React state updates
 * immediately while the engine only sees one push per frame.
 * `requestFrame` / `cancelFrame` default to requestAnimationFrame and are
 * injectable for tests.
 */
export function createFrameCoalescer(apply, {
  requestFrame = (cb) => requestAnimationFrame(cb),
  cancelFrame = (id) => cancelAnimationFrame(id),
} = {}) {
  let handle = null
  let scheduled = false
  let latest = null // { value } while a push is waiting for its frame

  function run() {
    scheduled = false
    handle = null
    if (latest === null) return
    const { value } = latest
    latest = null
    apply(value)
  }

  return {
    push(value) {
      latest = { value }
      if (!scheduled) {
        scheduled = true
        handle = requestFrame(run)
      }
    },
    /** Applies the waiting value now instead of at the next frame. */
    flush() {
      if (latest === null) return
      if (scheduled) cancelFrame(handle)
      run()
    },
    /** Drops the waiting value. */
    cancel() {
      if (scheduled) cancelFrame(handle)
      scheduled = false
      handle = null
      latest = null
    },
  }
}
