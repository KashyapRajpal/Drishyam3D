import { capToSlider, sliderToCap, SAMPLE_CAP_SLIDER_MAX } from '../ui/src/lib/sampleCapSlider.js'
import { MIN_SAMPLE_CAP, MAX_SAMPLE_CAP } from '../scripts/engine/raytracing/core/sample-budget.js'

const DECADE_CAPS = [1, 10, 100, 1000, 10000, 100000]

describe('sample cap slider mapping', () => {
  test('range endpoints map to the slider ends', () => {
    expect(capToSlider(MIN_SAMPLE_CAP)).toBe(0)
    expect(capToSlider(MAX_SAMPLE_CAP)).toBe(SAMPLE_CAP_SLIDER_MAX)
    expect(sliderToCap(0)).toBe(MIN_SAMPLE_CAP)
    expect(sliderToCap(SAMPLE_CAP_SLIDER_MAX)).toBe(MAX_SAMPLE_CAP)
  })

  test.each(DECADE_CAPS)('round-trips exactly at %i', (cap) => {
    expect(sliderToCap(capToSlider(cap))).toBe(cap)
  })

  test('decades are evenly spaced on the track', () => {
    const positions = DECADE_CAPS.map(capToSlider)
    const gaps = positions.slice(1).map((p, i) => p - positions[i])
    expect(new Set(gaps).size).toBe(1)
  })

  test('mid-range caps round-trip within 1%', () => {
    for (const cap of [12, 37, 250, 4096, 33333, 77777]) {
      const back = sliderToCap(capToSlider(cap))
      expect(Math.abs(back - cap) / cap).toBeLessThan(0.01)
    }
  })

  test('sliderToCap is monotonic and always an integer in range', () => {
    let previous = -Infinity
    for (let p = 0; p <= SAMPLE_CAP_SLIDER_MAX; p++) {
      const cap = sliderToCap(p)
      expect(Number.isInteger(cap)).toBe(true)
      expect(cap).toBeGreaterThanOrEqual(MIN_SAMPLE_CAP)
      expect(cap).toBeLessThanOrEqual(MAX_SAMPLE_CAP)
      expect(cap).toBeGreaterThanOrEqual(previous)
      previous = cap
    }
  })

  test('capToSlider is monotonic over the cap range', () => {
    let previous = -Infinity
    for (let cap = MIN_SAMPLE_CAP; cap <= MAX_SAMPLE_CAP; cap += 37) {
      const p = capToSlider(cap)
      expect(p).toBeGreaterThanOrEqual(previous)
      previous = p
    }
  })

  test('out-of-range inputs are clamped, not extrapolated', () => {
    expect(sliderToCap(-50)).toBe(MIN_SAMPLE_CAP)
    expect(sliderToCap(SAMPLE_CAP_SLIDER_MAX + 500)).toBe(MAX_SAMPLE_CAP)
    expect(capToSlider(0)).toBe(0)
    expect(capToSlider(10 ** 9)).toBe(SAMPLE_CAP_SLIDER_MAX)
  })
})
