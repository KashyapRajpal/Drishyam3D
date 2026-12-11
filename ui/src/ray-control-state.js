import { DEFAULT_LIGHT, mergeLight, nonNegative } from '../../scripts/engine/light-model.js'
import { DEFAULT_SAMPLE_CAP, clampSampleCap } from '../../scripts/engine/raytracing/core/sample-budget.js'

export const RAY_SETTING_OPTIONS = Object.freeze([1, 2, 4, 8, 16])

export const DEFAULT_RAY_TRACING_SETTINGS = Object.freeze({
  maxBounces: 4,
  samplesPerFrame: 1,
  maxSamples: DEFAULT_SAMPLE_CAP,
})

export const DEFAULT_HYBRID_LIGHT = Object.freeze({ ...DEFAULT_LIGHT, ambient: 0.2, exposure: 1 })

function clampInteger(value, fallback) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return fallback
  return Math.min(16, Math.max(1, Math.round(numeric)))
}

export function mergeRayTracingSettings(current = DEFAULT_RAY_TRACING_SETTINGS, partial = {}) {
  return {
    maxBounces: clampInteger(partial.maxBounces ?? current.maxBounces, DEFAULT_RAY_TRACING_SETTINGS.maxBounces),
    samplesPerFrame: clampInteger(partial.samplesPerFrame ?? current.samplesPerFrame, DEFAULT_RAY_TRACING_SETTINGS.samplesPerFrame),
    maxSamples: clampSampleCap(partial.maxSamples ?? current.maxSamples),
  }
}

export function mergeHybridLight(current = DEFAULT_HYBRID_LIGHT, partial = {}) {
  const next = { ...current, ...partial }
  return {
    ...mergeLight(current, partial),
    ambient: nonNegative(next.ambient, DEFAULT_HYBRID_LIGHT.ambient),
    exposure: nonNegative(next.exposure, DEFAULT_HYBRID_LIGHT.exposure),
  }
}
