import { useEffect, useState } from 'react'
import { getSceneFeatures } from '../scene-features.js'
import { useEngineSetting } from './useEngineSetting.js'

/** Splat renderer settings: state, engine sync, and the debug-view guard. */
export function useSplatSettings({ engineRef, engineReady, sceneKind, backend }) {
  const splatLoaded = sceneKind === 'splat'
  const [splatDebug, setSplatDebug] = useState('off')
  const [shDegree, setShDegree] = useState(3)
  const [splatRenderMode, setSplatRenderMode] = useState('instanced')
  const [splatSort, setSplatSort] = useState('bitonic')
  const [splatReduction, setSplatReduction] = useState('none')
  const [flipSplatY, setFlipSplatY] = useState(true)

  // splatLoaded re-pushes every setting when a splat scene replaces the previous one.
  useEngineSetting(engineRef, engineReady, 'setSplatDebugMode', splatDebug, [splatLoaded])

  // Debug views are renderer-specific; drop one the active renderer can't draw
  // (e.g. 'points' after switching to Tile) instead of leaving it selected but inert.
  useEffect(() => {
    if (!splatLoaded || splatDebug === 'off') return
    const modes = getSceneFeatures({ sceneKind, backend, splatRenderMode }).splatDebugModes
    if (!modes.includes(splatDebug)) setSplatDebug('off')
  }, [splatLoaded, splatDebug, splatRenderMode, sceneKind, backend])

  useEngineSetting(engineRef, engineReady, 'setSplatShDegree', shDegree, [splatLoaded])
  useEngineSetting(engineRef, engineReady, 'setSplatRenderMode', splatRenderMode, [splatLoaded])
  useEngineSetting(engineRef, engineReady, 'setSplatSort', splatSort, [splatLoaded])
  useEngineSetting(engineRef, engineReady, 'setSplatReduction', splatReduction, [splatLoaded])
  useEngineSetting(engineRef, engineReady, 'setSplatFlipY', flipSplatY, [splatLoaded])

  function resetSplatSettings() {
    setSplatDebug('off')
    setShDegree(3)
    setSplatRenderMode('instanced')
    setSplatSort('bitonic')
    setSplatReduction('none')
    setFlipSplatY(true)
  }

  return {
    splatLoaded,
    splatDebug, setSplatDebug,
    shDegree, setShDegree,
    splatRenderMode, setSplatRenderMode,
    splatSort, setSplatSort,
    splatReduction, setSplatReduction,
    flipSplatY, setFlipSplatY,
    resetSplatSettings,
  }
}
