import { useEffect, useMemo, useState } from 'react'
import { DEFAULT_SPLAT_RELIGHT, mergeSplatRelight } from '../../../scripts/engine/splat-relight.js'
import { createFrameCoalescer } from '../lib/rafCoalesce.js'

/** Approximate splat relight: state, resets, and engine sync (WebGPU engine only; ignored elsewhere). */
export function useSplatRelight({ engineRef, engineReady, splatLoaded }) {
  const [relight, setRelight] = useState(() => mergeSplatRelight())

  const updateRelight = (partial) => setRelight((prev) => mergeSplatRelight(prev, partial))
  const setRelightEnabled = (enabled) => setRelight((prev) => (
    mergeSplatRelight(prev, { enabled: typeof enabled === 'function' ? enabled(prev.enabled) : enabled })
  ))
  const setRelightLightType = (type) => updateRelight({ enabled: true, light: { type } })
  // Keeps `enabled`: "reset lights" should not switch relighting off.
  const resetRelightLights = () => setRelight((prev) => mergeSplatRelight(DEFAULT_SPLAT_RELIGHT, { enabled: prev.enabled }))
  const resetSplatRelight = () => setRelight(mergeSplatRelight())

  // Slider drags change the relight state many times a frame; the engine gets the latest one per frame.
  const pusher = useMemo(
    () => createFrameCoalescer((next) => engineRef.current?.setSplatRelight?.(next)),
    [engineRef],
  )
  // splatLoaded re-pushes the state when a new splat scene replaces the previous one.
  useEffect(() => {
    if (engineReady) pusher.push(relight)
  }, [engineReady, relight, splatLoaded, pusher])
  useEffect(() => () => pusher.cancel(), [pusher])

  return { relight, updateRelight, setRelightEnabled, setRelightLightType, resetRelightLights, resetSplatRelight }
}
