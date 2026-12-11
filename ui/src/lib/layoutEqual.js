import { isObjectLike, shallowEqualFields } from './shallowEqual.js'

// Gizmo layouts are rebuilt every frame. Changes below 0.1px are not visible,
// so numbers are compared on that grid instead of by serialising the layout.
const quantize = (n) => Math.round(n * 10) + 0

export function layoutsEqual(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return Object.is(quantize(a), quantize(b))
  if (isObjectLike(a) && isObjectLike(b)) return shallowEqualFields(a, b, layoutsEqual)
  return Object.is(a, b)
}
