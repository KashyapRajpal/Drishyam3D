import { getSceneFeatures, sceneKindFromAsset } from '../ui/src/scene-features.js'

describe('getSceneFeatures', () => {
  test.each(['primitive', 'cornell', 'sample'])('%s scene offers examples, shapes and every render mode', (sceneKind) => {
    const f = getSceneFeatures({ sceneKind, backend: 'webgl' })
    expect(f.showExamples).toBe(true)
    expect(f.showShapes).toBe(true)
    expect(f.showSplatControls).toBe(false)
    expect(f.renderModes).toEqual(['raster', 'raytrace-cpu', 'raytrace-gpu', 'hybrid-shadows'])
    expect(f.backends).toEqual(['webgpu', 'webgl'])
  })

  test('splat hides examples, shapes and ray tracing, and pins WebGPU', () => {
    const f = getSceneFeatures({ sceneKind: 'splat', backend: 'webgpu', hasRayScene: false })
    expect(f.showExamples).toBe(false)
    expect(f.showShapes).toBe(false)
    expect(f.showSplatControls).toBe(true)
    expect(f.renderModes).toEqual(['raster'])
    expect(f.backends).toEqual(['webgpu'])
  })

  test('ray-traceable glTF on WebGPU offers every mode that renders the asset itself', () => {
    const f = getSceneFeatures({ sceneKind: 'gltf', backend: 'webgpu', hasRayScene: true, hasHybridScene: true })
    expect(f.showExamples).toBe(false)
    expect(f.renderModes).toEqual(['raster', 'raytrace-cpu', 'raytrace-gpu', 'hybrid-shadows'])
    expect(f.backends).toEqual(['webgpu', 'webgl'])
  })

  test('glTF on WebGL drops WebGPU-only modes that would discard the asset', () => {
    const f = getSceneFeatures({ sceneKind: 'gltf', backend: 'webgl', hasRayScene: true, hasHybridScene: true })
    expect(f.renderModes).toEqual(['raster', 'raytrace-cpu'])
  })

  test('non-ray-traceable model is raster only', () => {
    const f = getSceneFeatures({ sceneKind: 'gltf', backend: 'webgpu', hasRayScene: false, hasHybridScene: false })
    expect(f.renderModes).toEqual(['raster'])
  })

  test('mesh .ply is pinned to WebGPU', () => {
    const f = getSceneFeatures({ sceneKind: 'mesh', backend: 'webgpu', hasRayScene: true, hasHybridScene: true })
    expect(f.backends).toEqual(['webgpu'])
    expect(f.showSplatControls).toBe(false)
  })
})

describe('sceneKindFromAsset', () => {
  test('maps loader kinds to scene kinds', () => {
    expect(sceneKindFromAsset('splat')).toBe('splat')
    expect(sceneKindFromAsset('mesh')).toBe('mesh')
    expect(sceneKindFromAsset('gltf')).toBe('gltf')
  })
})
