import { getSceneFeatures, lightGizmoVisible, sceneKindFromAsset, splatOptionDisabledReason, SPLAT_DEBUG_LABELS } from '../ui/src/scene-features.js'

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

describe('splat renderer options', () => {
  test('instanced splats enable reduction, and offer only implemented debug views', () => {
    const f = getSceneFeatures({ sceneKind: 'splat', backend: 'webgpu', splatRenderMode: 'instanced' })
    expect(f.splatOptions).toEqual({ reduction: true })
    expect(f.splatDebugModes).toEqual(['off', 'points', 'normals'])
    expect(splatOptionDisabledReason(f, 'reduction')).toBeNull()
  })

  test('tile splats disable reduction and swap in the tile debug views', () => {
    const f = getSceneFeatures({ sceneKind: 'splat', backend: 'webgpu', splatRenderMode: 'tile' })
    expect(f.showSplatControls).toBe(true)
    expect(f.splatOptions).toEqual({ reduction: false })
    expect(f.splatDebugModes).toEqual(['off', 'tile-density', 'normals'])
    expect(splatOptionDisabledReason(f, 'reduction')).toMatch(/Tile renderer/)
  })

  test('no scene kind offers a sort option: the splat sort is always radix', () => {
    for (const sceneKind of ['primitive', 'splat', 'gltf', 'mesh']) {
      for (const splatRenderMode of ['instanced', 'tile']) {
        const f = getSceneFeatures({ sceneKind, backend: 'webgpu', splatRenderMode })
        expect(f.splatOptions).not.toHaveProperty('sort')
      }
    }
  })

  test('splatOptionDisabledReason is null for unknown options and missing features', () => {
    const f = getSceneFeatures({ sceneKind: 'splat', backend: 'webgpu', splatRenderMode: 'tile' })
    expect(splatOptionDisabledReason(f, 'sort')).toBeNull()
    expect(splatOptionDisabledReason(f, 'nonsense')).toBeNull()
    expect(splatOptionDisabledReason(undefined, 'reduction')).toBeNull()
    expect(splatOptionDisabledReason({}, 'reduction')).toBeNull()
  })

  test('points-sorted is not offered — no renderer implements it', () => {
    for (const splatRenderMode of ['instanced', 'tile']) {
      const f = getSceneFeatures({ sceneKind: 'splat', backend: 'webgpu', splatRenderMode })
      expect(f.splatDebugModes).not.toContain('points-sorted')
    }
  })

  test('every offered debug mode has a label', () => {
    for (const splatRenderMode of ['instanced', 'tile']) {
      const f = getSceneFeatures({ sceneKind: 'splat', backend: 'webgpu', splatRenderMode })
      for (const mode of f.splatDebugModes) expect(SPLAT_DEBUG_LABELS[mode]).toBeTruthy()
    }
  })

  test('non-splat scenes offer no splat debug views', () => {
    const f = getSceneFeatures({ sceneKind: 'gltf', backend: 'webgpu', splatRenderMode: 'tile' })
    expect(f.splatOptions).toEqual({ reduction: true })
    expect(f.splatDebugModes).toEqual([])
  })
})

describe('sceneKindFromAsset', () => {
  test('maps loader kinds to scene kinds', () => {
    expect(sceneKindFromAsset('splat')).toBe('splat')
    expect(sceneKindFromAsset('mesh')).toBe('mesh')
    expect(sceneKindFromAsset('gltf')).toBe('gltf')
  })
})

describe('gpuPreferences gating', () => {
  const BOTH = ['high-performance', 'low-power']

  test.each(['primitive', 'cornell', 'sample'])('%s scene offers both GPU preferences on WebGPU only', (sceneKind) => {
    expect(getSceneFeatures({ sceneKind, backend: 'webgpu' }).gpuPreferences).toEqual(BOTH)
    expect(getSceneFeatures({ sceneKind, backend: 'webgl' }).gpuPreferences).toEqual([])
  })

  test('splat scene gates on the passed backend', () => {
    expect(getSceneFeatures({ sceneKind: 'splat', backend: 'webgpu' }).gpuPreferences).toEqual(BOTH)
    expect(getSceneFeatures({ sceneKind: 'splat', backend: 'webgl' }).gpuPreferences).toEqual([])
  })

  test.each(['gltf', 'mesh'])('%s asset gates on the passed backend', (sceneKind) => {
    expect(getSceneFeatures({ sceneKind, backend: 'webgpu' }).gpuPreferences).toEqual(BOTH)
    expect(getSceneFeatures({ sceneKind, backend: 'webgl' }).gpuPreferences).toEqual([])
  })

  test('tile splats on WebGPU still offer both preferences', () => {
    expect(getSceneFeatures({ sceneKind: 'splat', backend: 'webgpu', splatRenderMode: 'tile' }).gpuPreferences).toEqual(BOTH)
  })
})


describe('postEffects gating', () => {
  test.each(['primitive', 'cornell', 'sample', 'gltf', 'mesh'])('%s offers blur and dof on WebGPU raster', (sceneKind) => {
    expect(getSceneFeatures({ sceneKind, backend: 'webgpu' }).postEffects).toEqual(['blur', 'dof'])
  })

  test('splats get blur only: they write no depth for DoF', () => {
    expect(getSceneFeatures({ sceneKind: 'splat', backend: 'webgpu' }).postEffects).toEqual(['blur'])
    expect(getSceneFeatures({ sceneKind: 'splat', backend: 'webgpu', splatRenderMode: 'tile' }).postEffects).toEqual(['blur'])
  })

  test.each(['primitive', 'splat', 'gltf', 'mesh', 'cornell', 'sample'])('%s offers nothing on WebGL', (sceneKind) => {
    expect(getSceneFeatures({ sceneKind, backend: 'webgl' }).postEffects).toEqual([])
  })

  test.each(['raytrace-cpu', 'raytrace-gpu', 'hybrid-shadows'])('%s mode offers nothing', (renderMode) => {
    for (const sceneKind of ['primitive', 'gltf', 'sample']) {
      expect(getSceneFeatures({ sceneKind, backend: 'webgpu', renderMode }).postEffects).toEqual([])
    }
  })
})

describe('relight gating', () => {
  test('only WebGPU raster splats offer relight', () => {
    expect(getSceneFeatures({ sceneKind: 'splat', backend: 'webgpu' }).relight).toBe(true)
    expect(getSceneFeatures({ sceneKind: 'splat', backend: 'webgpu', splatRenderMode: 'tile' }).relight).toBe(true)
    expect(getSceneFeatures({ sceneKind: 'splat', backend: 'webgl' }).relight).toBe(false)
    expect(getSceneFeatures({ sceneKind: 'splat', backend: 'webgpu', renderMode: 'hybrid-shadows' }).relight).toBe(false)
  })

  test.each(['primitive', 'cornell', 'sample', 'gltf', 'mesh'])('%s never offers relight', (sceneKind) => {
    for (const backend of ['webgpu', 'webgl']) {
      expect(getSceneFeatures({ sceneKind, backend }).relight).toBe(false)
    }
  })

  test('normals view is labelled', () => {
    expect(SPLAT_DEBUG_LABELS.normals).toBe('Normals (Relight)')
  })
})

describe('light gizmo gating', () => {
  const splat = getSceneFeatures({ sceneKind: 'splat', backend: 'webgpu' })
  test('shown only while relight is offered and enabled, outside the visual tests', () => {
    expect(lightGizmoVisible({ features: splat, relightEnabled: true })).toBe(true)
    expect(lightGizmoVisible({ features: splat, relightEnabled: false })).toBe(false)
    expect(lightGizmoVisible({ features: splat, relightEnabled: true, isVisualTest: true })).toBe(false)
  })
  test('hidden for non-splat scenes, WebGL and ray modes even when enabled', () => {
    for (const features of [
      getSceneFeatures({ sceneKind: 'primitive', backend: 'webgpu' }),
      getSceneFeatures({ sceneKind: 'splat', backend: 'webgl' }),
      getSceneFeatures({ sceneKind: 'splat', backend: 'webgpu', renderMode: 'raytrace-gpu' }),
    ]) {
      expect(lightGizmoVisible({ features, relightEnabled: true })).toBe(false)
    }
  })
})

describe('sampleCap gating', () => {
  const MODES = ['raster', 'raytrace-cpu', 'raytrace-gpu', 'hybrid-shadows']

  test.each(['primitive', 'cornell', 'sample', 'gltf', 'mesh', 'splat'])('%s offers the sample cap only while path tracing', (sceneKind) => {
    for (const renderMode of MODES) {
      const expected = renderMode === 'raytrace-cpu' || renderMode === 'raytrace-gpu'
      expect(getSceneFeatures({ sceneKind, backend: 'webgpu', renderMode }).sampleCap).toBe(expected)
    }
  })

  test('CPU path tracing on WebGL still offers the cap', () => {
    expect(getSceneFeatures({ sceneKind: 'primitive', backend: 'webgl', renderMode: 'raytrace-cpu' }).sampleCap).toBe(true)
  })

  test('raster and default never offer the cap', () => {
    expect(getSceneFeatures({ sceneKind: 'primitive', backend: 'webgpu' }).sampleCap).toBe(false)
    expect(getSceneFeatures({ sceneKind: 'splat', backend: 'webgpu', splatRenderMode: 'tile' }).sampleCap).toBe(false)
  })
})

describe('returned feature arrays are immutable', () => {
  test('module-level and per-call arrays are frozen', () => {
    const f = getSceneFeatures({ sceneKind: 'primitive', backend: 'webgpu', hasRayScene: true, hasHybridScene: true })
    for (const list of [f.renderModes, f.backends, f.gpuPreferences, f.postEffects, f.splatDebugModes]) {
      expect(Object.isFrozen(list)).toBe(true)
    }
    const userAsset = getSceneFeatures({ sceneKind: 'gltf', backend: 'webgpu', hasRayScene: true, hasHybridScene: true })
    expect(Object.isFrozen(userAsset.renderModes)).toBe(true)
    expect(Object.isFrozen(getSceneFeatures({ sceneKind: 'mesh', backend: 'webgpu' }).backends)).toBe(true)
  })

  test('a caller that mutates a returned list throws instead of corrupting later calls', () => {
    const first = getSceneFeatures({ sceneKind: 'primitive', backend: 'webgpu' })
    expect(() => first.renderModes.push('nope')).toThrow(TypeError)
    expect(getSceneFeatures({ sceneKind: 'primitive', backend: 'webgpu' }).renderModes).toEqual(['raster', 'raytrace-cpu', 'raytrace-gpu', 'hybrid-shadows'])
  })
})
