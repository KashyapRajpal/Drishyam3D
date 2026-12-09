import { isObjectLike, shallowEqualFields } from './shallowEqual.js'

// Engine stats objects are rebuilt on every poll, so they are compared by value:
// top-level fields with Object.is, and nested objects (passMs, tileDensity,
// tileList, diagnostics) field by field. Numeric fields such as spp or sppCap
// need no listing.
const nestedEqual = (a, b) => Object.is(a, b) || (isObjectLike(a) && isObjectLike(b) && shallowEqualFields(a, b))

export function statsEqual(a, b) {
  if (Object.is(a, b)) return true
  if (!isObjectLike(a) || !isObjectLike(b)) return false
  return shallowEqualFields(a, b, nestedEqual)
}
