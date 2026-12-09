import { clampSampleCap, MIN_SAMPLE_CAP, MAX_SAMPLE_CAP } from '../../../scripts/engine/raytracing/core/sample-budget.js'

/**
 * Logarithmic mapping between the max-samples cap (1..100000) and a linear
 * slider position (0..SAMPLE_CAP_SLIDER_MAX). A linear range would leave almost
 * every useful cap in the first few percent of the track.
 */
export const SAMPLE_CAP_SLIDER_MIN = 0
export const SAMPLE_CAP_SLIDER_MAX = 1000

const LOG_MIN = Math.log10(MIN_SAMPLE_CAP)
const DECADES = Math.round(Math.log10(MAX_SAMPLE_CAP)) - Math.round(LOG_MIN)
const STEPS_PER_DECADE = SAMPLE_CAP_SLIDER_MAX / DECADES

/** Slider position for a sample cap. Powers of ten land on exact positions. */
export function capToSlider(cap) {
  const clamped = clampSampleCap(cap)
  return Math.round((Math.log10(clamped) - LOG_MIN) * STEPS_PER_DECADE)
}

/** Sample cap for a slider position, as an integer clamped to the valid range. */
export function sliderToCap(position) {
  const p = Math.min(SAMPLE_CAP_SLIDER_MAX, Math.max(SAMPLE_CAP_SLIDER_MIN, Number(position) || 0))
  return clampSampleCap(Math.round(10 ** (LOG_MIN + p / STEPS_PER_DECADE)))
}
