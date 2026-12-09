import { formatSampleCount, formatSppProgress, isSppDone } from '../ui/src/lib/sppProgress.js'

describe('formatSampleCount', () => {
  test('groups thousands', () => {
    expect(formatSampleCount(0)).toBe('0')
    expect(formatSampleCount(999)).toBe('999')
    expect(formatSampleCount(1234)).toBe('1,234')
    expect(formatSampleCount(100000)).toBe('100,000')
    expect(formatSampleCount(12345678)).toBe('12,345,678')
  })

  test('rounds fractions and treats non-finite values as zero', () => {
    expect(formatSampleCount(1234.6)).toBe('1,235')
    expect(formatSampleCount(NaN)).toBe('0')
    expect(formatSampleCount(undefined)).toBe('0')
  })
})

describe('formatSppProgress', () => {
  test('shows spp over the cap when the cap is known', () => {
    expect(formatSppProgress(1234, 100000)).toBe('1,234 / 100,000')
  })

  test('shows only the count when no cap is known', () => {
    expect(formatSppProgress(1234)).toBe('1,234')
    expect(formatSppProgress(1234, 0)).toBe('1,234')
    expect(formatSppProgress(undefined, undefined)).toBe('0')
  })
})

describe('isSppDone', () => {
  test('done once spp reaches the cap', () => {
    expect(isSppDone(99999, 100000)).toBe(false)
    expect(isSppDone(100000, 100000)).toBe(true)
    expect(isSppDone(100001, 100000)).toBe(true)
  })

  test('never done without a cap', () => {
    expect(isSppDone(5000)).toBe(false)
    expect(isSppDone(0, 0)).toBe(false)
  })
})
