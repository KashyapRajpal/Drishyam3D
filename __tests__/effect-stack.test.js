import {
  clearEffects,
  dropDisallowed,
  moveEffect,
  reconcileStack,
  setEffectEnabled,
  setEffectParam,
  visibleStack,
} from '../ui/src/lib/effectStack.js'

const catalog = [
  { id: 'blur', params: [{ name: 'radius', default: 4 }, { name: 'sigma', default: 2 }] },
  { id: 'dof', params: [{ name: 'focusDistance', default: 5 }] },
]

describe('effect stack helpers', () => {
  test('reconcileStack builds disabled defaults and keeps prior state', () => {
    const fresh = reconcileStack(catalog)
    expect(fresh).toEqual([
      { id: 'blur', enabled: false, params: { radius: 4, sigma: 2 } },
      { id: 'dof', enabled: false, params: { focusDistance: 5 } },
    ])
    const edited = setEffectParam(setEffectEnabled([fresh[1], fresh[0]], 'blur', true), 'blur', 'radius', 9)
    const again = reconcileStack(catalog, edited)
    expect(again).toBe(edited)
    expect(again.map((e) => e.id)).toEqual(['dof', 'blur'])
    expect(reconcileStack([catalog[0]], edited).map((e) => e.id)).toEqual(['blur'])
  })

  test('visibleStack hides unsupported effects but dropDisallowed keeps their values', () => {
    const stack = setEffectEnabled(reconcileStack(catalog), 'dof', true)
    expect(visibleStack(stack, ['blur']).map((e) => e.id)).toEqual(['blur'])
    const dropped = dropDisallowed(stack, ['blur'])
    expect(dropped.find((e) => e.id === 'dof')).toMatchObject({ enabled: false, params: { focusDistance: 5 } })
    expect(dropDisallowed(dropped, ['blur'])).toBe(dropped)
  })

  test('moveEffect swaps with the visible neighbour and stops at the ends', () => {
    const stack = reconcileStack(catalog)
    expect(moveEffect(stack, ['blur', 'dof'], 'blur', 1).map((e) => e.id)).toEqual(['dof', 'blur'])
    expect(moveEffect(stack, ['blur', 'dof'], 'blur', -1)).toBe(stack)
    expect(moveEffect(stack, ['blur'], 'blur', 1)).toBe(stack)
  })

  test('clearEffects disables everything and is a no-op when already clear', () => {
    const stack = reconcileStack(catalog)
    expect(clearEffects(stack)).toBe(stack)
    expect(clearEffects(setEffectEnabled(stack, 'blur', true)).every((e) => !e.enabled)).toBe(true)
  })
})
