/**
 * Which editor options are relevant to what is currently in the viewport.
 *
 * Every menu surface (top menu, floating bar, ray-tracing controls, command
 * palette) reads from getSceneFeatures() so they cannot disagree about what a
 * loaded asset supports.
 */

/**
 * - primitive: built-in cube/sphere (the default scene)
 * - cornell:   Cornell Box example (CPU or GPU path tracing)
 * - sample:    bundled sample glTF (Chronograph Watch)
 * - gltf:      user-loaded glTF / zip
 * - mesh:      user-loaded triangle-mesh .ply (WebGPU only)
 * - splat:     user-loaded 3D Gaussian splat .ply (WebGPU only)
 */
export const SCENE_KINDS = ['primitive', 'cornell', 'sample', 'gltf', 'mesh', 'splat']

const ALL_RENDER_MODES = ['raster', 'raytrace-cpu', 'raytrace-gpu', 'hybrid-shadows']

/** Maps the `kind` returned by loadAssetFiles/loadAssetFromDirectory to a scene kind. */
export function sceneKindFromAsset(assetKind) {
  if (assetKind === 'splat' || assetKind === 'mesh') return assetKind
  return 'gltf'
}

/**
 * @param {{ sceneKind: string, backend: 'webgpu'|'webgl', hasRayScene?: boolean, hasHybridScene?: boolean }} state
 * @returns {{
 *   showExamples: boolean,
 *   showShapes: boolean,
 *   showSplatControls: boolean,
 *   renderModes: string[],
 *   backends: string[],
 * }}
 */
export function getSceneFeatures({ sceneKind, backend, hasRayScene = false, hasHybridScene = false }) {
  // Built-in and example scenes act as a showcase: every render mode is offered,
  // and picking a ray mode loads the matching example scene.
  if (sceneKind === 'primitive' || sceneKind === 'cornell' || sceneKind === 'sample') {
    return {
      showExamples: true,
      showShapes: true,
      showSplatControls: false,
      renderModes: ALL_RENDER_MODES,
      backends: ['webgpu', 'webgl'],
    }
  }

  if (sceneKind === 'splat') {
    return {
      showExamples: false,
      showShapes: false,
      showSplatControls: true,
      renderModes: ['raster'],
      backends: ['webgpu'],
    }
  }

  // User-loaded model: only offer modes that render *this* asset. Any mode that
  // would load an example scene or switch backend would silently discard it.
  const renderModes = ['raster']
  if (hasRayScene) renderModes.push('raytrace-cpu')
  if (hasRayScene && backend === 'webgpu') renderModes.push('raytrace-gpu')
  if (hasHybridScene && backend === 'webgpu') renderModes.push('hybrid-shadows')

  return {
    showExamples: false,
    showShapes: false,
    showSplatControls: false,
    renderModes,
    backends: sceneKind === 'mesh' ? ['webgpu'] : ['webgpu', 'webgl'],
  }
}
