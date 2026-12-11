import { buildPaletteActions, filterPaletteActions } from '../ui/src/lib/commandPaletteActions.js'
import { getSceneFeatures } from '../ui/src/scene-features.js'

const noop = () => {}
const handlers = new Proxy({}, { get: () => noop })
const all = buildPaletteActions(handlers)
const ids = (state) => filterPaletteActions(all, getSceneFeatures(state)).map((a) => a.id)

describe('command palette gating', () => {
  test('action ids are unique', () => {
    expect(new Set(all.map((a) => a.id)).size).toBe(all.length)
  })

  test('primitive on WebGL: examples shown, no GPU/splat/post actions', () => {
    const v = ids({ sceneKind: 'primitive', backend: 'webgl' })
    expect(v).toEqual(expect.arrayContaining(['cornell-cpu', 'cornell-gpu', 'backend-gpu', 'backend-gl']))
    expect(v.some((id) => id.startsWith('gpu-') || id.startsWith('splat-') || id.startsWith('post-'))).toBe(false)
    expect(v).not.toContain('toggle-post-panel')
  })

  test('primitive on WebGPU adds GPU preference and post actions', () => {
    const v = ids({ sceneKind: 'primitive', backend: 'webgpu' })
    expect(v).toEqual(expect.arrayContaining(['gpu-high-performance', 'gpu-low-power', 'toggle-post-panel', 'post-clear']))
  })

  test('ray render modes hide post actions', () => {
    const v = ids({ sceneKind: 'primitive', backend: 'webgpu', renderMode: 'raytrace-gpu' })
    expect(v).not.toContain('toggle-post-panel')
  })

  test('instanced splat: splat actions, no examples, WebGL switch hidden', () => {
    const v = ids({ sceneKind: 'splat', backend: 'webgpu' })
    expect(v).toEqual(expect.arrayContaining(['splat-reduct-culled', 'splat-debug-points', 'splat-sh-0']))
    expect(v).not.toContain('splat-debug-tile-density')
    expect(v).not.toContain('cornell-cpu')
    expect(v).not.toContain('backend-gl')
  })

  test('tile splat hides the reduction options and swaps the debug views', () => {
    const v = ids({ sceneKind: 'splat', backend: 'webgpu', splatRenderMode: 'tile' })
    expect(v).not.toContain('splat-reduct-none')
    expect(v).not.toContain('splat-reduct-culled')
    expect(v).toContain('splat-debug-tile-density')
    expect(v).not.toContain('splat-debug-points')
    expect(v).toContain('splat-render-tile')
  })

  test('no sort action exists for any scene: the splat sort is always radix', () => {
    expect(all.some((a) => a.id.includes('sort') || a.label.includes('Sort'))).toBe(false)
    for (const state of [
      { sceneKind: 'splat', backend: 'webgpu' },
      { sceneKind: 'splat', backend: 'webgpu', splatRenderMode: 'tile' },
    ]) {
      expect(ids(state).some((id) => id.includes('sort'))).toBe(false)
    }
  })

  test('mesh scene is WebGPU-only', () => {
    expect(ids({ sceneKind: 'mesh', backend: 'webgpu' })).not.toContain('backend-gl')
  })

  describe('relight actions', () => {
    const relightIds = ['relight-toggle', 'relight-directional', 'relight-point', 'relight-reset']

    test('shown for WebGPU raster splats', () => {
      expect(ids({ sceneKind: 'splat', backend: 'webgpu' })).toEqual(expect.arrayContaining(relightIds))
    })

    test.each([
      ['cube', { sceneKind: 'primitive', backend: 'webgpu' }],
      ['mesh', { sceneKind: 'mesh', backend: 'webgpu' }],
      ['gltf', { sceneKind: 'gltf', backend: 'webgpu' }],
      ['webgl', { sceneKind: 'primitive', backend: 'webgl' }],
      ['ray mode', { sceneKind: 'primitive', backend: 'webgpu', renderMode: 'raytrace-gpu' }],
    ])('hidden for %s', (_name, state) => {
      const v = ids(state)
      for (const id of relightIds) expect(v).not.toContain(id)
    })
  })
})
