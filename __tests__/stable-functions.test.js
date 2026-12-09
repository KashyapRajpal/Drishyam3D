import { createStableFunctions } from '../ui/src/lib/stableFunctions.js'

describe('createStableFunctions', () => {
  test('wrappers keep identity while the latest callbacks change', () => {
    const latestRef = { current: { greet: (name) => `v1 ${name}` } }
    const stable = createStableFunctions(latestRef.current, latestRef)
    const first = stable.greet
    latestRef.current = { greet: (name) => `v2 ${name}` }
    expect(stable.greet).toBe(first)
    expect(stable.greet('a')).toBe('v2 a')
  })

  test('forwards arguments and return values', () => {
    const latestRef = { current: { add: (a, b) => a + b } }
    const stable = createStableFunctions(latestRef.current, latestRef)
    expect(stable.add(2, 3)).toBe(5)
  })

  test('keeps one wrapper per key and exposes the same keys', () => {
    const latestRef = { current: { a: () => 1, b: () => 2 } }
    const stable = createStableFunctions(latestRef.current, latestRef)
    expect(Object.keys(stable)).toEqual(['a', 'b'])
    expect(stable.a).not.toBe(stable.b)
  })

  test('a function that updater-style setters receive is passed through unchanged', () => {
    let value = 1
    const latestRef = { current: { bump: (fn) => { value = fn(value) } } }
    const stable = createStableFunctions(latestRef.current, latestRef)
    stable.bump((v) => v + 10)
    expect(value).toBe(11)
  })
})
