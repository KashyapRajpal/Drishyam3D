import { useEffect, useState } from 'react'

/** Polls engine (or CPU ray coordinator) stats while something displays them. */
export function useStatsPolling({ engineRef, rayCoordinatorRef, engineReady, showStats, renderMode, showTileDensity }) {
  const [stats, setStats] = useState(null)

  useEffect(() => {
    const progressive = renderMode === 'raytrace-cpu' || renderMode === 'raytrace-gpu'
    // The density legend reads its summary from stats, so poll for it too.
    if ((!showStats && !progressive && !showTileDensity) || !engineReady) return
    const engine = renderMode === 'raytrace-cpu' ? rayCoordinatorRef.current : engineRef.current
    const timer = setInterval(() => {
      if (engine && typeof engine.getStats === 'function') {
        const currentStats = engine.getStats()
        if (currentStats) setStats(currentStats)
      }
    }, 200)
    return () => clearInterval(timer)
  }, [showStats, engineReady, renderMode, showTileDensity])

  return stats
}
