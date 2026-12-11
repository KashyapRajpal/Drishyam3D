import { useEffect, useRef } from 'react'
import {
  resetScene as resetSceneOp,
  loadSampleGltf,
  loadAssetFiles,
  loadAssetFromDirectory,
} from '@engine/scene-ops.js'
import { sceneKindFromAsset } from '../scene-features.js'
import { pickFilesViaInput } from '../lib/fileAccess.js'
import { useStableFunctions } from './useStableFunctions.js'

/**
 * Scene/asset loaders and reset. Ray/splat/scene state is passed in as objects
 * returned by useSceneState / useSplatSettings.
 */
export function useAssetActions({
  engineRef, geometryFactoryRef, rayCoordinatorRef,
  engineReady, backend, setBackend, enginePowerPreference,
  scene, splat, resetSplatRelight, raySettings, hybridLight, setRenderMode, setError,
}) {
  const pickerActiveRef = useRef(false)
  const pendingActionRef = useRef(null)

  // Actions that need WebGPU switch backend first and run once the new engine is ready.
  // Returns true when the action was deferred (caller must stop).
  function deferToWebGPU(action) {
    if (backend === 'webgpu') return false
    pendingActionRef.current = action
    setBackend('webgpu')
    return true
  }

  // Re-initialising the engine drops the loaded scene, so UI state resets with it.
  useEffect(() => {
    scene.resetSceneState(pendingActionRef.current ? null : 'cube')
    splat.resetSplatSettings()
    resetSplatRelight()
    scene.setRayPaused(false)
  }, [backend, enginePowerPreference])

  async function loadBuiltInSample() {
    const engine = engineRef.current
    if (!engine) return
    try {
      await rayCoordinatorRef.current?.setRenderMode('raster')
      const drawable = await loadSampleGltf({ engine })
      await rayCoordinatorRef.current?.setSceneAsset(drawable)
      scene.setHasRayScene(true)
      scene.setHasHybridScene(true)
      scene.setHasModelLoaded(true)
      scene.setSceneKind('sample')
      scene.setCurrentShape(null)
      setError(null)
      return drawable
    } catch (err) {
      scene.setSceneKind('primitive')
      scene.setCurrentShape('cube')
      setError(`Sample GLTF Error: ${err?.message || String(err)}`)
    }
  }

  async function handleLoadSample() {
    if (deferToWebGPU('sample')) {
      setError(null)
      return
    }
    return await loadBuiltInSample()
  }

  async function handleLoadSampleWithHybridShadows() {
    try {
      if (deferToWebGPU('hybrid-shadows')) return
      const drawable = await loadBuiltInSample()
      if (drawable && rayCoordinatorRef.current) {
        await rayCoordinatorRef.current.setRenderMode('hybrid-shadows')
        rayCoordinatorRef.current.setLight(hybridLight)
        setRenderMode('hybrid-shadows')
        scene.setRayPaused(false)
        setError(null)
      }
    } catch (err) {
      setError(`Hybrid Shadows Sample Error: ${err?.message || String(err)}`)
    }
  }

  // CPU and GPU Cornell loads differ only in the loader argument, mode and error label.
  async function loadCornell(coordinator, { loadArgs, mode, errorLabel }) {
    try {
      await coordinator.loadCornellBox(...loadArgs)
      await coordinator.setRenderMode(mode)
      coordinator.setRayTracingSettings(raySettings)
      scene.setHasModelLoaded(true)
      scene.setSceneKind('cornell')
      scene.setCurrentShape(null)
      scene.setHasRayScene(true)
      scene.setHasHybridScene(false)
      scene.setRayPaused(false)
      setError(null)
    } catch (err) {
      setError(`${errorLabel} Error: ${err?.message || String(err)}`)
    }
  }

  async function handleLoadCornellBox() {
    const coordinator = rayCoordinatorRef.current
    if (!coordinator) return
    await loadCornell(coordinator, { loadArgs: [], mode: 'raytrace-cpu', errorLabel: 'CPU Ray Tracing' })
  }

  async function handleLoadGpuCornellBox() {
    if (deferToWebGPU('gpu-cornell')) return
    const coordinator = rayCoordinatorRef.current
    if (!coordinator) return
    await loadCornell(coordinator, { loadArgs: ['raytrace-gpu'], mode: 'raytrace-gpu', errorLabel: 'GPU Ray Tracing' })
  }

  async function handleLoadAssetFolder() {
    const engine = engineRef.current
    if (!engine) return
    if (pickerActiveRef.current || window.__DRISHYAM_PICKER_ACTIVE) return
    pickerActiveRef.current = true
    window.__DRISHYAM_PICKER_ACTIVE = true
    try {
      await rayCoordinatorRef.current?.setRenderMode('raster')
      let kind, drawable
      if (window.showDirectoryPicker) {
        const dirHandle = await window.showDirectoryPicker()
        ;({ kind, drawable } = await loadAssetFromDirectory({ engine, dirHandle, flipY: splat.flipSplatY }))
      } else {
        const isWebGPU = backend === 'webgpu'
        const files = await pickFilesViaInput({
          accept: isWebGPU ? '.ply,.spz,.gltf,.bin,image/*' : '.gltf,.bin,image/*',
          multiple: true,
        })
        if (!files?.length) return
        ;({ kind, drawable } = await loadAssetFiles({ engine, files, flipY: splat.flipSplatY }))
      }
      const rayTraceable = !!drawable?.rayTracing
      await rayCoordinatorRef.current?.setSceneAsset(rayTraceable ? drawable : null)
      scene.setHasRayScene(rayTraceable)
      scene.setHasHybridScene(rayTraceable)
      scene.setSceneKind(sceneKindFromAsset(kind))
      scene.setHasModelLoaded(true)
      setError(null)
    } catch (err) {
      if (err?.name !== 'AbortError') setError(`Load Asset Error: ${err?.message || String(err)}`)
    } finally {
      pickerActiveRef.current = false
      window.__DRISHYAM_PICKER_ACTIVE = false
    }
  }

  async function handleResetScene() {
    const engine = engineRef.current
    const geometryFactory = geometryFactoryRef.current
    if (!engine || !geometryFactory) return
    try {
      await rayCoordinatorRef.current?.setRenderMode('raster')
      await resetSceneOp({ engine, geometryFactory })
      await rayCoordinatorRef.current?.setSceneAsset(null)
      scene.resetSceneState('cube')
      splat.setSplatDebug('off')
      setError(null)
    } catch (err) {
      setError(err?.message || String(err))
    }
  }

  // Runs after the backend switch has produced a fresh engine.
  useEffect(() => {
    if (!engineReady || !engineRef.current) return
    const pendingAction = pendingActionRef.current
    if (!pendingAction) return
    pendingActionRef.current = null

    if (pendingAction === 'sample') {
      loadBuiltInSample()
    } else if (pendingAction === 'hybrid-shadows') {
      handleLoadSampleWithHybridShadows()
    } else if (pendingAction === 'gpu-cornell') {
      handleLoadGpuCornellBox()
    }
  }, [engineReady])

  // Stable identities: consumers (command palette, memoised props) keep their
  // memo across renders, while each call still runs the latest handler.
  return useStableFunctions({
    deferToWebGPU,
    handleLoadSample,
    handleLoadSampleWithHybridShadows,
    handleLoadCornellBox,
    handleLoadGpuCornellBox,
    handleLoadAssetFolder,
    handleResetScene,
  })
}
