import { useEffect, useState } from 'react'
import { initEngine } from '@engine/app-facade.js'
import { createDefaultCube, createDefaultTexturedCube, createSphere, createTexturedSphere } from '@engine/geometry.js'
import { createWebGPUGeometryFactory } from '@engine/webgpu-facade.js'
import { setupSettings } from '@engine/settings.js'
import logoJpg from '@assets/logo/drishyam3d_logo.jpg'
import { buildBootSources } from '../bundledSources.js'

/**
 * Boots the raster engine (and tears it down) whenever the backend or GPU
 * adapter preference changes, and publishes it on the window for the visual
 * tests. Returns a counter that increments after each successful boot.
 *
 * `fileContents` is deliberately read from the render that triggered the boot,
 * not subscribed to: edited shaders are applied through the engine, not by re-booting.
 */
export function useEngine({
  canvasRef, engineRef, geometryFactoryRef, rayCoordinatorRef,
  backend, enginePowerPreference, fileContents, isVisualTest, setError,
}) {
  const [engineReady, setEngineReady] = useState(0)

  useEffect(() => {
    let cancelled = false

    async function boot() {
      const canvas = canvasRef.current
      if (!canvas) return

      const { shaderSources, scriptSource } = buildBootSources(backend, fileContents)

      const engine = await initEngine({
        canvas,
        backend,
        shaderSources,
        scriptSource,
        powerPreference: enginePowerPreference ?? undefined,
        onError: (err) => {
          if (!cancelled) setError(err?.message || String(err))
        },
      })

      if (cancelled) {
        if (engine && typeof engine.destroy === 'function') {
          try { engine.destroy() } catch (e) { /* ignore */ }
        }
        return
      }
      engineRef.current = engine
      rayCoordinatorRef.current?.setRasterEngine(engine)

      if (typeof window !== 'undefined') {
        window.__DRISHYAM_ENGINE = engine
        if (isVisualTest) {
          import('@engine/raytracing/visual-test-api.js').then(({ createRayVisualTestApi }) => {
            if (!cancelled) {
              window.__DRISHYAM_RAY_TEST = createRayVisualTestApi({ engine, coordinator: rayCoordinatorRef.current })
            }
          }).catch((err) => console.error('Failed to initialize visual test API:', err))
        }
      }

      setupSettings(() => {})
      geometryFactoryRef.current = backend === 'webgpu'
        ? createWebGPUGeometryFactory(engine.device, logoJpg)
        : {
            createCube: () => createDefaultCube(engine.gl),
            createTexturedCube: () => createDefaultTexturedCube(engine.gl, logoJpg),
            createSphere: () => createSphere(engine.gl),
            createTexturedSphere: () => createTexturedSphere(engine.gl, logoJpg),
          }

      setEngineReady((n) => n + 1)
    }

    boot()

    return () => {
      cancelled = true
      if (typeof window !== 'undefined') {
        if (window.__DRISHYAM_ENGINE === engineRef.current) window.__DRISHYAM_ENGINE = null
        window.__DRISHYAM_RAY_TEST = null
      }
      if (engineRef.current) {
        if (typeof engineRef.current.destroy === 'function') {
          try { engineRef.current.destroy() } catch (e) { /* ignore */ }
        }
        engineRef.current = null
      }
      rayCoordinatorRef.current?.setRasterEngine(null)
      geometryFactoryRef.current = null
    }
  }, [backend, enginePowerPreference])

  return engineReady
}
