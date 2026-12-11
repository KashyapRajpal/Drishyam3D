import { useEffect, useRef, useState } from 'react'
import { statsEqual } from '../lib/statsEqual.js'
import { isProgressiveRenderMode } from '../scene-features.js'

/** Polls engine (or CPU ray coordinator) stats while something displays them. */
export function useStatsPolling({ engineRef, rayCoordinatorRef, engineReady, showStats, renderMode, showTileDensity }) {
  const [stats, setStats] = useState(null)
  // Last polled value, so an unchanged poll does not re-render the app.
  const lastRef = useRef(null)

  useEffect(() => {
    const progressive = isProgressiveRenderMode(renderMode)
    // The density legend reads its summary from stats, so poll for it too.
    if ((!showStats && !progressive && !showTileDensity) || !engineReady) return
    const engine = renderMode === 'raytrace-cpu' ? rayCoordinatorRef.current : engineRef.current
    const timer = setInterval(() => {
      if (engine && typeof engine.getStats === 'function') {
        const currentStats = engine.getStats()
        if (currentStats && !statsEqual(lastRef.current, currentStats)) {
          lastRef.current = currentStats
          setStats(currentStats)
        }
      }
    }, 200)
    return () => {
      clearInterval(timer)
      // Stats from the previous mode or engine must not linger.
      lastRef.current = null
      setStats(null)
    }
  }, [showStats, engineReady, renderMode, showTileDensity])

  return stats
}
