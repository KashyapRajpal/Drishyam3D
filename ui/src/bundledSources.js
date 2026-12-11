// Lives in ui/src (not lib/) on purpose: glob keys are relative to this file and
// the explorer paths depend on the "../../" prefix they produce.
// Everything Vite bundles for the editor: default shader/script sources (?raw)
// and the globbed engine/shader/scene file maps. Not importable from Jest
// (?raw and import.meta.glob are Vite-only), so keep pure logic elsewhere.
import defaultVert from '@assets/shaders/default.vert?raw'
import defaultFrag from '@assets/shaders/default.frag?raw'
import defaultWgsl from '@assets/shaders/default.wgsl?raw'
import splatWgsl from '@assets/shaders/splat.wgsl?raw'
import splatShWgsl from '@assets/shaders/splat-sh.wgsl?raw'
import splatRelightWgsl from '@assets/shaders/splat-relight.wgsl?raw'
import splatSortWgsl from '@assets/shaders/splat-sort.wgsl?raw'
import fullscreenTriangleWgsl from '@assets/shaders/fullscreen-triangle.wgsl?raw'
import blitWgsl from '@assets/shaders/blit.wgsl?raw'
import tileRenderWgsl from '@assets/shaders/splat-tile-render.wgsl?raw'
import splatCullWgsl from '@assets/shaders/splat-cull.wgsl?raw'
import splatRadixWgsl from '@assets/shaders/splat-radix-sort.wgsl?raw'
import postBlurWgsl from '@assets/shaders/post-blur.wgsl?raw'
import postDofWgsl from '@assets/shaders/post-dof.wgsl?raw'
import raytraceWgsl from '@assets/shaders/raytrace.wgsl?raw'
import hybridGbufferWgsl from '@assets/shaders/hybrid-gbuffer.wgsl?raw'
import hybridCompositeWgsl from '@assets/shaders/hybrid-composite.wgsl?raw'
import hybridShadowWgsl from '@assets/shaders/hybrid-shadow.wgsl?raw'
import defaultScript from '@scripts/scene-script.js?raw'

export const shaderFiles = Object.freeze(import.meta.glob('../../assets/shaders/**/*.{vert,frag,glsl,wgsl}', { query: '?raw', import: 'default' }))
export const engineFiles = Object.freeze(import.meta.glob('../../scripts/engine/**/*.js', { query: '?raw', import: 'default' }))
const sceneFilesAll = import.meta.glob('../../scripts/**/*.js', { query: '?raw', import: 'default' })
export const sceneFiles = Object.freeze(Object.fromEntries(Object.entries(sceneFilesAll).filter(([path]) => !path.includes('/engine/'))))

export const defaultVertPath = Object.keys(shaderFiles).find((p) => p.endsWith('default.vert'))
export const defaultFragPath = Object.keys(shaderFiles).find((p) => p.endsWith('default.frag'))
export const defaultWgslPath = Object.keys(shaderFiles).find((p) => p.endsWith('default.wgsl'))
export const sceneScriptPath = Object.keys(sceneFiles).find((p) => p.endsWith('scene-script.js'))

/** Bundled contents of the four files the editor can reset to defaults. */
export const editableDefaults = Object.freeze((() => {
  const defaults = {}
  if (sceneScriptPath) defaults[sceneScriptPath] = defaultScript
  if (defaultVertPath) defaults[defaultVertPath] = defaultVert
  if (defaultFragPath) defaults[defaultFragPath] = defaultFrag
  if (defaultWgslPath) defaults[defaultWgslPath] = defaultWgsl
  return defaults
})())

/** Path -> lazy loader (or string) for every file the explorer can show. */
export const fileContentMap = Object.freeze({
  ...shaderFiles,
  ...engineFiles,
  ...sceneFilesAll,
  ...editableDefaults,
})

export function initialOpenFiles() {
  return [
    { path: sceneScriptPath, name: 'scene-script.js', role: 'script', isDirty: false, handle: null },
    { path: defaultWgslPath, name: 'default.wgsl', role: 'wgsl', isDirty: false, handle: null },
    { path: defaultVertPath, name: 'default.vert', role: 'vert', isDirty: false, handle: null },
    { path: defaultFragPath, name: 'default.frag', role: 'frag', isDirty: false, handle: null },
  ].filter((f) => f.path)
}

/** Shader + script sources for an engine boot; edited files win over bundled defaults. */
export function buildBootSources(backend, fileContents) {
  const shaderSources = backend === 'webgpu'
    ? {
        wgsl: fileContents[defaultWgslPath] ?? defaultWgsl,
        splatWgsl,
        splatShWgsl,
        splatRelightWgsl,
        splatSortWgsl,
        fullscreenTriangleWgsl,
        blitWgsl,
        tileRenderWgsl,
        splatCullWgsl,
        splatRadixWgsl,
        postBlurWgsl,
        postDofWgsl,
        raytraceWgsl,
        hybridGbufferWgsl,
        hybridCompositeWgsl,
        hybridShadowWgsl,
      }
    : { vertex: fileContents[defaultVertPath] ?? defaultVert, fragment: fileContents[defaultFragPath] ?? defaultFrag }
  return { shaderSources, scriptSource: fileContents[sceneScriptPath] ?? defaultScript }
}
