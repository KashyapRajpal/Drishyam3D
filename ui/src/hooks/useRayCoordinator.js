import { useEffect } from 'react'
import { initCpuRayEngine } from '@engine/cpu-ray-facade.js'
import { createCpuRayWorker } from '@engine/raytracing/cpu/cpu-ray-worker-client.js'
import { createRayTracingCoordinator } from '@engine/raytracing-coordinator.js'

function initBundledCpuRayEngine(options) {
  return initCpuRayEngine({ ...options, workerFactory: createCpuRayWorker })
}

/** Creates the ray-tracing coordinator once and keeps it in rayCoordinatorRef. */
export function useRayCoordinator({ cpuCanvasRef, engineRef, rayCoordinatorRef, setRenderMode, setError }) {
  useEffect(() => {
    if (!cpuCanvasRef.current) return
    const coordinator = createRayTracingCoordinator({
      cpuCanvas: cpuCanvasRef.current,
      cpuFactory: initBundledCpuRayEngine,
      onModeChange: setRenderMode,
      onError: (err) => setError(err?.message || String(err)),
    })
    rayCoordinatorRef.current = coordinator
    if (engineRef.current) coordinator.setRasterEngine(engineRef.current)
    const handleResize = () => coordinator.resize()
    window.addEventListener('resize', handleResize)
    return () => {
      window.removeEventListener('resize', handleResize)
      coordinator.destroy()
      if (rayCoordinatorRef.current === coordinator) rayCoordinatorRef.current = null
    }
  }, [])
}

/** Trigger engine/coordinator resize when switching modes or resizing panels. */
export function useViewportResize(engineRef, rayCoordinatorRef, layoutDeps) {
  useEffect(() => {
    const timer = setTimeout(() => {
      rayCoordinatorRef.current?.resize()
      if (engineRef.current && typeof engineRef.current.resize === 'function') {
        engineRef.current.resize()
      }
    }, 50)
    return () => clearTimeout(timer)
  }, layoutDeps)
}
