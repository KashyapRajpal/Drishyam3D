import { rgbToHex, hexToRgb } from '../ui/src/lib/colorHex.js'

describe('colorHex', () => {
  test('rgbToHex clamps and pads', () => {
    expect(rgbToHex([1, 0, 0.5])).toBe('#ff0080')
    expect(rgbToHex([2, -1, 0])).toBe('#ff0000')
    expect(rgbToHex([0, 0, 0.02])).toBe('#000005')
  })
  test('hexToRgb parses and falls back to white', () => {
    expect(hexToRgb('#ff0000')).toEqual([1, 0, 0])
    expect(hexToRgb('nope')).toEqual([1, 1, 1])
  })
  test('round-trips byte-exact colours', () => {
    expect(rgbToHex(hexToRgb('#12ab9f'))).toBe('#12ab9f')
  })
})
