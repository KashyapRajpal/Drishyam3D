/**
 * Trailing debounce with explicit flush/cancel. Each call replaces the queued
 * arguments and restarts the timer, so `fn` runs once with the latest ones.
 * `pending()` returns the queued arguments, or null when nothing is queued.
 * `timers` is injectable for tests.
 */
export function createDebouncer(fn, delayMs, timers = globalThis) {
  let timer = null
  let queued = null

  function run() {
    const args = queued
    timer = null
    queued = null
    if (args) fn(...args)
  }

  return {
    call(...args) {
      if (timer !== null) timers.clearTimeout(timer)
      queued = args
      timer = timers.setTimeout(run, delayMs)
    },
    /** Runs the queued call now. */
    flush() {
      if (queued === null) return
      timers.clearTimeout(timer)
      run()
    },
    /** Drops the queued call without running it. */
    cancel() {
      if (timer !== null) timers.clearTimeout(timer)
      timer = null
      queued = null
    },
    pending() {
      return queued
    },
  }
}
