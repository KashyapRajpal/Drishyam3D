import {
  GPU_PREFERENCE_STORAGE_KEY,
  GPU_PREFERENCE_LABELS,
  loadPowerPreference,
  savePowerPreference,
} from '../ui/src/lib/gpuPreference.js'
import {
  POWER_PREFERENCES,
  DEFAULT_POWER_PREFERENCE,
} from '../scripts/engine/webgpu-helpers.js'

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    data,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { data.set(key, String(value)) },
  }
}

const throwingStorage = {
  getItem: () => { throw new Error('SecurityError: storage blocked') },
  setItem: () => { throw new Error('QuotaExceededError') },
}

describe('gpu preference persistence', () => {
  test('uses the engine constants for its values and default', () => {
    expect(POWER_PREFERENCES).toEqual(['high-performance', 'low-power'])
    expect(DEFAULT_POWER_PREFERENCE).toBe('high-performance')
    expect(Object.keys(GPU_PREFERENCE_LABELS)).toEqual(POWER_PREFERENCES)
  })

  test('save then load round-trips a preference through the storage key', () => {
    const storage = memoryStorage()
    savePowerPreference('low-power', storage)

    expect(storage.data.get(GPU_PREFERENCE_STORAGE_KEY)).toBe('low-power')
    expect(loadPowerPreference(storage)).toBe('low-power')
  })

  test('nothing stored loads the default', () => {
    expect(loadPowerPreference(memoryStorage())).toBe(DEFAULT_POWER_PREFERENCE)
  })

  test('an invalid stored value loads the default', () => {
    const storage = memoryStorage({ [GPU_PREFERENCE_STORAGE_KEY]: 'turbo' })
    expect(loadPowerPreference(storage)).toBe(DEFAULT_POWER_PREFERENCE)
  })

  test('saving an invalid value stores the default instead', () => {
    const storage = memoryStorage()
    expect(savePowerPreference('nope', storage)).toBe(DEFAULT_POWER_PREFERENCE)
    expect(storage.data.get(GPU_PREFERENCE_STORAGE_KEY)).toBe(DEFAULT_POWER_PREFERENCE)
  })

  test('a storage that throws on read yields the default without throwing', () => {
    expect(() => loadPowerPreference(throwingStorage)).not.toThrow()
    expect(loadPowerPreference(throwingStorage)).toBe(DEFAULT_POWER_PREFERENCE)
  })

  test('a storage that throws on write does not throw and still returns the value', () => {
    expect(() => savePowerPreference('low-power', throwingStorage)).not.toThrow()
    expect(savePowerPreference('low-power', throwingStorage)).toBe('low-power')
  })

  test('with no window (Node/Jest) the default storage is absent and defaults apply', () => {
    expect(loadPowerPreference()).toBe(DEFAULT_POWER_PREFERENCE)
    expect(() => savePowerPreference('low-power')).not.toThrow()
  })
})
