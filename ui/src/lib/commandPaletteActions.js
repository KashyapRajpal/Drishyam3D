import { SPLAT_DEBUG_LABELS } from '../scene-features.js'
import { SABERCAT_URL } from './externalLinks.js'

/**
 * The full (ungated) palette. Gating metadata lives on each action
 * (`example`, `splatOption`, `splatDebugMode`, `postEffects`, `backend`,
 * `gpuPreference`, `relight`, category 'Splatting'); filterPaletteActions applies it.
 */
export function buildPaletteActions(h) {
  return [
    { id: 'mode-view', label: 'Switch to Minimal View Mode', category: 'Layout', run: () => h.setUiMode('view') },
    { id: 'mode-edit', label: 'Switch to Edit Studio Mode', category: 'Layout', run: () => h.setUiMode('edit') },
    { id: 'cornell-cpu', label: 'Load Cornell Box (CPU Path Tracing)', category: 'Ray Tracing', example: true, run: h.loadCornellBox },
    { id: 'cornell-gpu', label: 'Load Cornell Box (GPU Path Tracing)', category: 'Ray Tracing', example: true, run: h.loadGpuCornellBox },
    { id: 'load-sample-raster', label: 'Load Sample glTF Model (Raster)', category: 'Assets', run: h.loadSample },
    { id: 'load-sample-shadows', label: 'Load Sample glTF Model (Ray-Traced Shadows)', category: 'Ray Tracing', example: true, run: h.loadSampleWithHybridShadows },
    { id: 'load-folder', label: 'Load Asset Folder (GLTF / PLY / SPZ)', category: 'Assets', run: h.loadAssetFolder },
    { id: 'open-file', label: 'Open Local Shader/Script File...', category: 'File', shortcut: '⌘O', run: h.openLocalFile },
    { id: 'save-file', label: 'Save Active File to Disk', category: 'File', shortcut: '⌘S', run: h.saveActiveFile },
    { id: 'backend-gpu', label: 'Switch Renderer to WebGPU', category: 'Engine', backend: 'webgpu', run: () => h.setBackend('webgpu') },
    { id: 'backend-gl', label: 'Switch Renderer to WebGL', category: 'Engine', backend: 'webgl', run: () => h.setBackend('webgl') },
    { id: 'gpu-high-performance', gpuPreference: 'high-performance', label: 'GPU: Prefer Discrete GPU (High Performance)', category: 'Engine', run: () => h.changePowerPreference('high-performance') },
    { id: 'gpu-low-power', gpuPreference: 'low-power', label: 'GPU: Prefer Integrated GPU (Low Power)', category: 'Engine', run: () => h.changePowerPreference('low-power') },
    { id: 'splat-sort-bitonic', splatOption: 'sort', label: 'Splat Sort: GPU Bitonic', category: 'Splatting', run: () => h.setSplatSort('bitonic') },
    { id: 'splat-sort-radix', splatOption: 'sort', label: 'Splat Sort: GPU Radix', category: 'Splatting', run: () => h.setSplatSort('radix') },
    { id: 'splat-reduct-none', splatOption: 'reduction', label: 'Splat Culling: None', category: 'Splatting', run: () => h.setSplatReduction('none') },
    { id: 'splat-reduct-culled', splatOption: 'reduction', label: 'Splat Culling: Frustum / Grid Culled', category: 'Splatting', run: () => h.setSplatReduction('culled') },
    { id: 'splat-render-instanced', label: 'Splat Renderer: Instanced Quads', category: 'Splatting', run: () => h.setSplatRenderMode('instanced') },
    { id: 'splat-render-tile', label: 'Splat Renderer: Tile-Based Compute', category: 'Splatting', run: () => h.setSplatRenderMode('tile') },
    { id: 'splat-sh-0', label: 'Splat Spherical Harmonics: Degree 0 (Diffuse)', category: 'Splatting', run: () => h.setShDegree(0) },
    { id: 'splat-sh-1', label: 'Splat Spherical Harmonics: Degree 1 (First-Order)', category: 'Splatting', run: () => h.setShDegree(1) },
    { id: 'splat-sh-2', label: 'Splat Spherical Harmonics: Degree 2 (Second-Order)', category: 'Splatting', run: () => h.setShDegree(2) },
    { id: 'splat-sh-3', label: 'Splat Spherical Harmonics: Degree 3 (Full View-Dependent)', category: 'Splatting', run: () => h.setShDegree(3) },
    { id: 'splat-flip-y', label: 'Splat Orientation: Toggle Flip Y-Axis', category: 'Splatting', run: () => h.setFlipSplatY((f) => !f) },
    ...Object.entries(SPLAT_DEBUG_LABELS).map(([mode, label]) => (
      { id: `splat-debug-${mode}`, splatDebugMode: mode, label: `Splat Debug: ${label}`, category: 'Splatting', run: () => h.setSplatDebug(mode) }
    )),
    { id: 'relight-toggle', relight: true, label: 'Relight: On/Off', category: 'Relight', run: h.toggleRelight },
    { id: 'relight-directional', relight: true, label: 'Relight: Directional light', category: 'Relight', run: () => h.setRelightLightType('directional') },
    { id: 'relight-point', relight: true, label: 'Relight: Point light', category: 'Relight', run: () => h.setRelightLightType('point') },
    { id: 'relight-reset', relight: true, label: 'Relight: Reset lights', category: 'Relight', run: h.resetRelightLights },
    { id: 'toggle-stats', label: 'Toggle Real-Time Performance HUD', category: 'View', run: () => h.setShowStats((s) => !s) },
    { id: 'toggle-post-panel', postEffects: true, label: 'Toggle Post-Processing Panel', category: 'Post FX', run: h.toggleEffectsPanel },
    { id: 'post-clear', postEffects: true, label: 'Post FX: Clear All Effects', category: 'Post FX', run: h.clearEffects },
    { id: 'reset-scene', label: 'Reset 3D Scene', category: 'Scene', run: h.resetScene },
    { id: 'help-shortcuts', label: 'View Keyboard Shortcuts', category: 'Help', run: h.openShortcuts },
    { id: 'open-sabercat', label: 'Open Sabercat (native renderer)', category: 'Help', run: () => window.open(SABERCAT_URL, '_blank', 'noopener,noreferrer') },
  ]
}

/** The only place palette gating reads sceneFeatures. */
export function filterPaletteActions(actions, sceneFeatures) {
  const hasPostEffects = sceneFeatures.postEffects.length > 0
  return actions.filter((action) => {
    if (action.example && !sceneFeatures.showExamples) return false
    if (action.category === 'Splatting' && !sceneFeatures.showSplatControls) return false
    if (action.splatOption && !sceneFeatures.splatOptions[action.splatOption]) return false
    if (action.splatDebugMode && !sceneFeatures.splatDebugModes.includes(action.splatDebugMode)) return false
    if (action.relight && !sceneFeatures.relight) return false
    if (action.postEffects && !hasPostEffects) return false
    if (action.backend && !sceneFeatures.backends.includes(action.backend)) return false
    if (action.gpuPreference && !sceneFeatures.gpuPreferences.includes(action.gpuPreference)) return false
    return true
  })
}
