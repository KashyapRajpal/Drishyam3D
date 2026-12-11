import { useState } from 'react'
import {
  DEFAULT_RAY_TRACING_SETTINGS,
  mergeRayTracingSettings,
  DEFAULT_HYBRID_LIGHT,
  mergeHybridLight,
} from '../ray-control-state.js'

export function useRayTracingSettings({ rayCoordinatorRef, setError }) {
  const [raySettings, setRaySettings] = useState(() => mergeRayTracingSettings(DEFAULT_RAY_TRACING_SETTINGS))
  const [hybridLight, setHybridLight] = useState(() => mergeHybridLight(DEFAULT_HYBRID_LIGHT))

  function updateRayTracingSettings(partial) {
    const next = mergeRayTracingSettings(raySettings, partial)
    try {
      rayCoordinatorRef.current?.setRayTracingSettings(next)
      setRaySettings(next)
      setError(null)
    } catch (err) {
      setError(`Ray Tracing Settings Error: ${err?.message || String(err)}`)
    }
  }

  function updateHybridLight(partial) {
    const next = mergeHybridLight(hybridLight, partial)
    try {
      rayCoordinatorRef.current?.setLight(next)
      setHybridLight(next)
      setError(null)
    } catch (err) {
      setError(`Hybrid Light Error: ${err?.message || String(err)}`)
    }
  }

  return { raySettings, hybridLight, updateRayTracingSettings, updateHybridLight }
}
