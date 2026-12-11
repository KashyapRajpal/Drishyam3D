/** Ray-tracing mode switching and run controls for the Ray Tracing panel. */
export function useRayModeControls({
  rayCoordinatorRef, scene, raySettings, hybridLight, deferToWebGPU, assets, setError,
}) {
  const { rayPaused, setRayPaused, hasRayScene, hasHybridScene } = scene

  async function selectRayRenderMode(nextMode) {
    const coordinator = rayCoordinatorRef.current
    if (!coordinator) return
    try {
      if (rayPaused) coordinator.resume()

      if (nextMode === 'raster') {
        await coordinator.setRenderMode('raster')
      } else if (nextMode === 'raytrace-cpu') {
        if (!hasRayScene) {
          await assets.handleLoadCornellBox()
        } else {
          await coordinator.setRenderMode('raytrace-cpu')
          coordinator.setRayTracingSettings(raySettings)
        }
      } else if (nextMode === 'raytrace-gpu') {
        if (deferToWebGPU('gpu-cornell')) return
        if (!hasRayScene) {
          await assets.handleLoadGpuCornellBox()
        } else {
          await coordinator.setRenderMode('raytrace-gpu')
          coordinator.setRayTracingSettings(raySettings)
        }
      } else if (nextMode === 'hybrid-shadows') {
        if (deferToWebGPU('hybrid-shadows')) return
        if (!hasHybridScene) {
          await assets.handleLoadSampleWithHybridShadows()
        } else {
          await coordinator.setRenderMode('hybrid-shadows')
          coordinator.setLight(hybridLight)
        }
      }
      setRayPaused(false)
      setError(null)
    } catch (err) {
      setError(`Ray Tracing Error: ${err?.message || String(err)}`)
    }
  }

  function toggleRayPause() {
    const coordinator = rayCoordinatorRef.current
    if (!coordinator) return
    if (rayPaused) coordinator.resume()
    else coordinator.pause()
    setRayPaused((value) => !value)
  }

  function resetRayAccumulation() {
    rayCoordinatorRef.current?.resetAccumulation()
  }

  return { selectRayRenderMode, toggleRayPause, resetRayAccumulation }
}
