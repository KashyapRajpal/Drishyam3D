import { statsEqual } from '../ui/src/lib/statsEqual.js'

const base = () => ({
  backend: 'webgpu',
  renderMode: 'raytrace-gpu',
  fps: 60,
  spp: 12,
  sppCap: 64,
  passMs: { sort: 1.5, render: 3.25 },
  tileDensity: null,
  tileList: { entries: 10, capacity: 100, overflow: false },
  diagnostics: { stackOverflows: 0, nonFinite: 0, rays: 500 },
})

describe('statsEqual', () => {
  test('equal values in fresh objects compare equal', () => {
    expect(statsEqual(base(), base())).toBe(true)
  })

  test('same reference and null/null are equal', () => {
    const s = base()
    expect(statsEqual(s, s)).toBe(true)
    expect(statsEqual(null, null)).toBe(true)
  })

  test('null against an object is a change', () => {
    expect(statsEqual(null, base())).toBe(false)
    expect(statsEqual(base(), null)).toBe(false)
  })

  test('a changed top-level number is a change, including sppCap', () => {
    expect(statsEqual(base(), { ...base(), fps: 61 })).toBe(false)
    expect(statsEqual(base(), { ...base(), spp: 13 })).toBe(false)
    expect(statsEqual(base(), { ...base(), sppCap: 128 })).toBe(false)
  })

  test('a changed nested field is a change', () => {
    const s = base()
    expect(statsEqual(s, { ...s, passMs: { ...s.passMs, render: 4 } })).toBe(false)
    expect(statsEqual(s, { ...s, diagnostics: { ...s.diagnostics, rays: 501 } })).toBe(false)
    expect(statsEqual(s, { ...s, tileList: { ...s.tileList, overflow: true } })).toBe(false)
  })

  test('nested objects appearing or disappearing are a change', () => {
    const s = base()
    expect(statsEqual(s, { ...s, tileDensity: { maxPerTile: 4 } })).toBe(false)
    expect(statsEqual(s, { ...s, passMs: undefined })).toBe(false)
  })

  test('an added or removed key is a change', () => {
    const s = base()
    expect(statsEqual(s, { ...s, extra: 1 })).toBe(false)
    const { fps, ...rest } = s
    expect(statsEqual(s, rest)).toBe(false)
  })

  test('NaN in the same field is not a spurious change', () => {
    expect(statsEqual({ fps: NaN }, { fps: NaN })).toBe(true)
  })
})
