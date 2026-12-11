import fs from 'fs';
import path from 'path';
import {
  DENSITY_LOG2_MAX,
  DENSITY_TICKS,
  densityGradientCss,
  densityToUnit,
  summarizeTileCounts,
  turbo,
} from '../scripts/engine/tile-density.js';

const shader = fs.readFileSync(
  path.join(__dirname, '..', 'assets', 'shaders', 'splat-tile-render.wgsl'),
  'utf8',
);

describe('tile density scale', () => {
  test('log scale matches the shader constant', () => {
    const m = shader.match(/const DENSITY_LOG2_MAX : f32 = ([\d.]+);/);
    expect(Number(m[1])).toBe(DENSITY_LOG2_MAX);
  });

  test('legend ticks are frozen so shared consumers cannot change them', () => {
    expect(Object.isFrozen(DENSITY_TICKS)).toBe(true);
    expect(() => DENSITY_TICKS.push(1)).toThrow(TypeError);
    expect(() => { DENSITY_TICKS[0] = 2; }).toThrow(TypeError);
  });

  test('maps counts onto [0, 1] monotonically, empty tiles to 0', () => {
    expect(densityToUnit(0)).toBe(0);
    expect(densityToUnit(2 ** DENSITY_LOG2_MAX)).toBeCloseTo(1, 3);
    expect(densityToUnit(1e9)).toBe(1);
    const units = DENSITY_TICKS.map(densityToUnit);
    expect([...units].sort((a, b) => a - b)).toEqual(units);
  });

  test('turbo runs near-black → cyan → green → orange → dark red and stays in range', () => {
    const lum = ([r, g, b]) => r + g + b;
    expect(lum(turbo(0))).toBeLessThan(0.4);            // near-black low end
    const [rc, gc, bc] = turbo(0.25);
    expect(Math.min(gc, bc)).toBeGreaterThan(rc);        // cyan
    const [rg, gg, bg] = turbo(0.5);
    expect(gg).toBeGreaterThan(Math.max(rg, bg));        // green
    const [ro, go, bo] = turbo(0.75);
    expect(ro).toBeGreaterThan(go);
    expect(go).toBeGreaterThan(bo);                      // orange
    const [r1, g1, b1] = turbo(1);
    expect(r1).toBeGreaterThan(g1 + b1);                 // dark red high end
    for (let t = 0; t <= 1; t += 0.05) {
      for (const c of turbo(t)) {
        expect(c).toBeGreaterThanOrEqual(0);
        expect(c).toBeLessThanOrEqual(1);
      }
    }
  });

  test('shader and JS use the same turbo coefficients', () => {
    for (const coeff of ['4.61539260', '-42.66032258', '12.64194608', '-89.90310912', '2.82956604']) {
      expect(shader).toContain(coeff);
    }
  });

  test('legend gradient has evenly spaced stops', () => {
    const css = densityGradientCss(4);
    expect(css).toMatch(/^linear-gradient\(to right, /);
    expect(css.match(/rgb\(/g)).toHaveLength(5);
  });
});

describe('summarizeTileCounts', () => {
  test('reports occupancy, max, mean over occupied tiles, and the key-list length', () => {
    expect(summarizeTileCounts(new Uint32Array([0, 4, 0, 10, 6]))).toEqual({
      tiles: 5,
      occupiedTiles: 3,
      maxPerTile: 10,
      meanPerOccupiedTile: 20 / 3,
      totalEntries: 20,
    });
  });

  test('handles an empty frame', () => {
    expect(summarizeTileCounts(new Uint32Array(4))).toMatchObject({ occupiedTiles: 0, maxPerTile: 0, meanPerOccupiedTile: 0 });
  });
});
