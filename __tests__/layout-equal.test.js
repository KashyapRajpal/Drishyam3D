import { layoutsEqual } from '../ui/src/lib/layoutEqual.js'

const layout = (overrides = {}) => ({
  visible: true,
  type: 'point',
  origin: { x: 100.25, y: 200 },
  axes: [
    { id: 'x', enabled: true, end: { x: 150, y: 200 } },
    { id: 'y', enabled: false, end: { x: 100, y: 150 } },
  ],
  ...overrides,
})

describe('layoutsEqual', () => {
  test('identical and structurally equal layouts are equal', () => {
    expect(layoutsEqual(layout(), layout())).toBe(true)
    const l = layout()
    expect(layoutsEqual(l, l)).toBe(true)
  })

  test('sub-0.1px jitter is ignored', () => {
    expect(layoutsEqual(layout(), layout({ origin: { x: 100.26, y: 200.04 }, axes: layout().axes }))).toBe(true)
  })

  test('a visible change of 0.1px or more is a change', () => {
    const moved = layout({ origin: { x: 100.5, y: 200 } })
    expect(layoutsEqual(layout(), moved)).toBe(false)
  })

  test('nested array entries are compared', () => {
    const toggled = layout({
      axes: [
        { id: 'x', enabled: false, end: { x: 150, y: 200 } },
        { id: 'y', enabled: false, end: { x: 100, y: 150 } },
      ],
    })
    expect(layoutsEqual(layout(), toggled)).toBe(false)
  })

  test('type, visibility and missing fields are changes', () => {
    expect(layoutsEqual(layout(), layout({ type: 'sun' }))).toBe(false)
    expect(layoutsEqual({ visible: false }, layout())).toBe(false)
    expect(layoutsEqual({ visible: false }, { visible: false })).toBe(true)
    expect(layoutsEqual(layout(), layout({ tip: { x: 1, y: 1 } }))).toBe(false)
  })

  test('array against object with the same keys is a change', () => {
    expect(layoutsEqual([1, 2], { 0: 1, 1: 2 })).toBe(false)
  })

  test('null is only equal to null', () => {
    expect(layoutsEqual(null, null)).toBe(true)
    expect(layoutsEqual(null, { visible: false })).toBe(false)
  })

  test('NaN coordinates do not count as a change every frame', () => {
    expect(layoutsEqual({ origin: { x: NaN } }, { origin: { x: NaN } })).toBe(true)
  })
})
