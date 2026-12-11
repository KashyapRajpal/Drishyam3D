import {
  DEFAULT_SAMPLE_CAP,
  MAX_SAMPLE_CAP,
  MIN_SAMPLE_CAP,
  clampSampleCap,
  samplesThisFrame,
} from '../scripts/engine/raytracing/core/sample-budget.js';

describe('sample budget', () => {
  test('exports the agreed cap range with the default at the maximum', () => {
    expect(MIN_SAMPLE_CAP).toBe(1);
    expect(MAX_SAMPLE_CAP).toBe(100000);
    expect(DEFAULT_SAMPLE_CAP).toBe(MAX_SAMPLE_CAP);
  });

  test('clampSampleCap rounds and clamps finite values into the range', () => {
    expect(clampSampleCap(2.4)).toBe(2);
    expect(clampSampleCap(2.6)).toBe(3);
    expect(clampSampleCap('250')).toBe(250);
    expect(clampSampleCap(0)).toBe(MIN_SAMPLE_CAP);
    expect(clampSampleCap(-40)).toBe(MIN_SAMPLE_CAP);
    expect(clampSampleCap(100001)).toBe(MAX_SAMPLE_CAP);
    expect(clampSampleCap(Number.MAX_SAFE_INTEGER)).toBe(MAX_SAMPLE_CAP);
  });

  test('clampSampleCap falls back for non-finite input', () => {
    expect(clampSampleCap(undefined)).toBe(DEFAULT_SAMPLE_CAP);
    expect(clampSampleCap(Number.NaN)).toBe(DEFAULT_SAMPLE_CAP);
    expect(clampSampleCap(Number.POSITIVE_INFINITY)).toBe(DEFAULT_SAMPLE_CAP);
    expect(clampSampleCap('many', 7)).toBe(7);
  });

  test('samplesThisFrame takes the full batch while far from the cap', () => {
    expect(samplesThisFrame(0, 4, 100)).toBe(4);
    expect(samplesThisFrame(96, 4, 100)).toBe(4);
  });

  test('samplesThisFrame truncates the last batch to the remaining budget', () => {
    expect(samplesThisFrame(98, 4, 100)).toBe(2);
    expect(samplesThisFrame(99, 4, 100)).toBe(1);
  });

  test('samplesThisFrame is zero at or beyond the cap, including after lowering it', () => {
    expect(samplesThisFrame(100, 4, 100)).toBe(0);
    expect(samplesThisFrame(150, 4, 100)).toBe(0);
  });
});
