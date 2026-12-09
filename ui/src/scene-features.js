/**
 * Which editor options are relevant to what is currently in the viewport.
 *
 * Every menu surface (top menu, floating bar, ray-tracing controls, command
 * palette) reads from getSceneFeatures() so they cannot disagree about what a
 * loaded asset supports.
 */

import { POWER_PREFERENCES } from '../../scripts/engine/webgpu-helpers.js'

/**
 * - primitive: built-in cube/sphere (the default scene)
 * - cornell:   Cornell Box example (CPU or GPU path tracing)
 * - sample:    bundled sample glTF (Chronograph Watch)
 * - gltf:      user-loaded glTF / zip
 * - mesh:      user-loaded triangle-mesh .ply (WebGPU only)
 * - splat:     user-loaded 3D Gaussian splat .ply / .spz (WebGPU only)
 */
export const SCENE_KINDS = ['primitive', 'cornell', 'sample', 'gltf', 'mesh', 'splat']

const ALL_RENDER_MODES = ['raster', 'raytrace-cpu', 'raytrace-gpu', 'hybrid-shadows']

/** Maps the `kind` returned by loadAssetFiles/loadAssetFromDirectory to a scene kind. */
export function sceneKindFromAsset(assetKind) {
  if (assetKind === 'splat' || assetKind === 'mesh') return assetKind
  return 'gltf'
}

/**
 * Post-processing runs only on the WebGPU raster path. DoF needs a depth buffer,
 * which only the mesh renderer writes (splats are alpha-blended and have none),
 * so splats are offered blur alone. Cornell is a ray-only scene whose raster
 * view is the default cube, so it shares the mesh list.
 */
export const MESH_POST_EFFECTS = Object.freeze(['blur', 'dof'])
export const SPLAT_POST_EFFECTS = Object.freeze(['blur'])

function postEffectsFor(backend, renderMode, effects) {
  return backend === 'webgpu' && renderMode === 'raster' ? effects : []
}

function relightFor(sceneKind, backend, renderMode) {
  return sceneKind === 'splat' && backend === 'webgpu' && renderMode === 'raster'
}

/**
 * Whether the viewport light gizmo is drawn: wherever relighting is offered
 * (features.relight) and switched on. Never in the visual-test path, whose
 * goldens capture the bare canvas.
 */
export function lightGizmoVisible({ features, relightEnabled, isVisualTest = false }) {
  return !!features?.relight && !!relightEnabled && !isVisualTest
}

function gpuPreferencesFor(backend) {
  return backend === 'webgpu' ? POWER_PREFERENCES : []
}

const ALL_SPLAT_OPTIONS = Object.freeze({ sort: true, reduction: true })
// The tile renderer always orders with its own radix sort and rejects
// off-screen splats in preprocess.
const TILE_SPLAT_OPTIONS = Object.freeze({ sort: false, reduction: false })

/**
 * Debug views each splat renderer actually implements. Only these are offered,
 * so a mode never silently falls back to the normal image.
 */
export const SPLAT_DEBUG_MODES = Object.freeze({
  instanced: Object.freeze(['off', 'points', 'normals']),
  tile: Object.freeze(['off', 'tile-density', 'normals']),
})

export const SPLAT_DEBUG_LABELS = Object.freeze({
  off: 'Off (Full Splats)',
  points: 'Points (Centers)',
  'tile-density': 'Tile Density (Heatmap)',
  normals: 'Normals (Relight)',
})

/** Why a splat option is disabled, for tooltips. Null when it is enabled. */
export function splatOptionDisabledReason(features, option) {
  if (features.splatOptions[option]) return null
  return 'Not used by the Tile renderer'
}

/**
 * @param {{
 *   sceneKind: string,
 *   backend: 'webgpu'|'webgl',
 *   hasRayScene?: boolean,
 *   hasHybridScene?: boolean,
 *   splatRenderMode?: 'instanced'|'tile',
 *   renderMode?: string,
 * }} state
 * @returns {{
 *   showExamples: boolean,
 *   showShapes: boolean,
 *   showSplatControls: boolean,
 *   splatOptions: { sort: boolean, reduction: boolean },
 *   splatDebugModes: string[],
 *   renderModes: string[],
 *   backends: string[],
 *   gpuPreferences: string[],
 *   postEffects: string[],
 *   relight: boolean,
 * }}
 *   gpuPreferences: WebGPU adapter choices ('high-performance' / 'low-power').
 *   Empty on WebGL, which has no adapter choice. Gated on the passed backend, so
 *   it holds for every scene kind, including splats.
 *   relight: approximate splat relighting; WebGPU raster splats only (the
 *   engine has no relight path on WebGL or in the ray-traced modes).
 */
export function getSceneFeatures({ sceneKind, backend, hasRayScene = false, hasHybridScene = false, splatRenderMode = 'instanced', renderMode = 'raster' }) {
  // Built-in and example scenes act as a showcase: every render mode is offered,
  // and picking a ray mode loads the matching example scene.
  if (sceneKind === 'primitive' || sceneKind === 'cornell' || sceneKind === 'sample') {
    return {
      showExamples: true,
      showShapes: true,
      showSplatControls: false,
      splatOptions: ALL_SPLAT_OPTIONS,
      splatDebugModes: [],
      renderModes: ALL_RENDER_MODES,
      backends: ['webgpu', 'webgl'],
      gpuPreferences: gpuPreferencesFor(backend),
      postEffects: postEffectsFor(backend, renderMode, MESH_POST_EFFECTS),
      relight: relightFor(sceneKind, backend, renderMode),
    }
  }

  if (sceneKind === 'splat') {
    return {
      showExamples: false,
      showShapes: false,
      showSplatControls: true,
      splatOptions: splatRenderMode === 'tile' ? TILE_SPLAT_OPTIONS : ALL_SPLAT_OPTIONS,
      splatDebugModes: splatRenderMode === 'tile' ? SPLAT_DEBUG_MODES.tile : SPLAT_DEBUG_MODES.instanced,
      renderModes: ['raster'],
      backends: ['webgpu'],
      gpuPreferences: gpuPreferencesFor(backend),
      postEffects: postEffectsFor(backend, renderMode, SPLAT_POST_EFFECTS),
      relight: relightFor(sceneKind, backend, renderMode),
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
    splatOptions: ALL_SPLAT_OPTIONS,
    splatDebugModes: [],
    renderModes,
    backends: sceneKind === 'mesh' ? ['webgpu'] : ['webgpu', 'webgl'],
    gpuPreferences: gpuPreferencesFor(backend),
    postEffects: postEffectsFor(backend, renderMode, MESH_POST_EFFECTS),
    relight: relightFor(sceneKind, backend, renderMode),
  }
}
