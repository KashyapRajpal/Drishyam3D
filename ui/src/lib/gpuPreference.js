/**
 * Persisted WebGPU adapter preference (discrete vs integrated GPU).
 *
 * Storage is wrapped throughout: private mode and blocked site data make
 * localStorage throw, and the preference must then fall back to the default
 * instead of breaking the editor.
 */

import { DEFAULT_POWER_PREFERENCE, normalizePowerPreference } from '../../../scripts/engine/webgpu-helpers.js'

export const GPU_PREFERENCE_STORAGE_KEY = 'drishyam3d.gpuPowerPreference'

export const GPU_PREFERENCE_LABELS = Object.freeze({
  'high-performance': 'Discrete GPU (High Performance)',
  'low-power': 'Integrated GPU (Low Power)',
})

function safeLocalStorage() {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch (e) {
    return null
  }
}

/** @returns {'high-performance'|'low-power'} the stored preference, or the default. */
export function loadPowerPreference(storage = safeLocalStorage()) {
  try {
    return normalizePowerPreference(storage?.getItem(GPU_PREFERENCE_STORAGE_KEY))
  } catch (e) {
    return DEFAULT_POWER_PREFERENCE
  }
}

/** Persists the preference (normalized) and returns the value that was stored. */
export function savePowerPreference(value, storage = safeLocalStorage()) {
  const normalized = normalizePowerPreference(value)
  try {
    storage?.setItem(GPU_PREFERENCE_STORAGE_KEY, normalized)
  } catch (e) {
    // Not persisted; the in-memory preference still applies for this session.
  }
  return normalized
}
