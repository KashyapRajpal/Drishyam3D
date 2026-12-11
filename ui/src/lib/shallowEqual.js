/** True for non-null objects, arrays included. */
export function isObjectLike(value) {
  return value !== null && typeof value === 'object'
}

/** Same own keys (and same array-ness), with `valueEqual` holding for every key. */
export function shallowEqualFields(a, b, valueEqual = Object.is) {
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && valueEqual(a[key], b[key]))
}
