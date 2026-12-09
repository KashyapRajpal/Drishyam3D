import fs from 'fs';
import path from 'path';
import {
  DEFAULT_SPLAT_RELIGHT,
  RELIGHT_MIN_DIST2,
  RELIGHT_PARAMS_FLOATS,
  RELIGHT_VIEW,
  SPLAT_NORMAL_SLOTS,
  facingNormal,
  mergeSplatRelight,
  relightUniform,
  shadeSplat,
  splatNormal,
  splatNormalInto,
  writeRelightParams,
} from '../scripts/engine/splat-relight.js';
import { DEFAULT_LIGHT, LIGHT_TYPE, mergeLight } from '../scripts/engine/light-model.js';

const wgsl = fs.readFileSync(path.join(__dirname, '..', 'assets', 'shaders', 'splat-relight.wgsl'), 'utf8');
const wgslConst = (name) => {
  const m = wgsl.match(new RegExp(`const\\s+${name}\\s*:\\s*\\w+\\s*=\\s*([0-9.]+)u?;`));
  if (!m) throw new Error(`${name} not found in splat-relight.wgsl`);
  return Number(m[1]);
};

const expectVec = (actual, expected, digits = 6) => {
  expect(actual).toHaveLength(expected.length);
  expected.forEach((v, i) => expect(actual[i]).toBeCloseTo(v, digits));
};

// Covariance R·S²·Rᵀ for a (w,x,y,z) quaternion, to check the normal is its
// smallest-eigenvalue eigenvector independently of the column formula.
function covariance(q, s) {
  const [w, x, y, z] = q;
  const R = [
    [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
    [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
    [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)],
  ];
  return R.map((ra) => R.map((rb) => ra[0] * rb[0] * s[0] ** 2 + ra[1] * rb[1] * s[1] ** 2 + ra[2] * rb[2] * s[2] ** 2));
}
const mulVec = (M, v) => M.map((row) => row[0] * v[0] + row[1] * v[1] + row[2] * v[2]);

describe('shared JS / WGSL constants', () => {
  test('light type, view and falloff codes match the shader', () => {
    expect(wgslConst('RELIGHT_LIGHT_POINT')).toBe(LIGHT_TYPE.point);
    expect(wgslConst('RELIGHT_VIEW_NORMALS')).toBe(RELIGHT_VIEW.normals);
    expect(wgslConst('RELIGHT_MIN_DIST2')).toBe(RELIGHT_MIN_DIST2);
  });

  test('SplatRelight is 12 x 32-bit fields', () => {
    const body = wgsl.match(/struct SplatRelight\s*\{([^}]*)\}/)[1];
    const lanes = { 'vec3<f32>': 3, f32: 1, u32: 1 };
    const fields = [...body.matchAll(/:\s*(vec3<f32>|f32|u32)\s*,/g)].map((m) => lanes[m[1]]);
    // vec3 + scalar pairs fill 16-byte rows, so the lane count is the float count.
    expect(fields.reduce((a, b) => a + b, 0)).toBe(RELIGHT_PARAMS_FLOATS);
  });

  test('normal lanes are the packed pads the shader reads', () => {
    expect(SPLAT_NORMAL_SLOTS).toEqual([3, 11, 15]);
    expect(wgsl).toMatch(/vec3<f32>\(s\.posPad\.w, s\.covA\.w, s\.covB\.w\)/);
  });
});

describe('splatNormal', () => {
  test('identity rotation picks the smallest scale axis', () => {
    expectVec(splatNormal(1, 0, 0, 0, 2, 1, 3), [0, 1, 0]);
    expectVec(splatNormal(1, 0, 0, 0, 0.1, 1, 3), [1, 0, 0]);
    expectVec(splatNormal(1, 0, 0, 0, 1, 1, 0.01), [0, 0, 1]);
  });

  test('is the smallest-eigenvalue eigenvector of the covariance', () => {
    const raw = [0.7, 0.2, -0.5, 0.4];
    const len = Math.hypot(...raw);
    const q = raw.map((c) => c / len);
    const s = [0.3, 0.02, 0.5];
    const n = splatNormal(...q, ...s);
    expect(Math.hypot(...n)).toBeCloseTo(1, 6);
    expectVec(mulVec(covariance(q, s), n), n.map((c) => c * s[1] ** 2));
  });

  test('normalizes an unnormalized quaternion', () => {
    expectVec(splatNormal(2, 0, 0, 0, 1, 1, 0.1), [0, 0, 1]);
  });
});

describe('splatNormalInto', () => {
  test('writes the splatNormal result at the offset, leaving neighbouring entries alone', () => {
    let s = 99;
    const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296) * 2 - 1;
    for (let t = 0; t < 500; t++) {
      const q = [rnd(), rnd(), rnd(), rnd()];
      const scale = [Math.abs(rnd()) + 1e-3, Math.abs(rnd()) + 1e-3, Math.abs(rnd()) + 1e-3];
      const out = new Float32Array(8).fill(-7);
      splatNormalInto(out, 2, ...q, ...scale);
      const want = splatNormal(...q, ...scale);
      expect(Array.from(out.subarray(2, 5))).toEqual(want.map(Math.fround));
      expect(out[0]).toBe(-7);
      expect(out[1]).toBe(-7);
      expect(out[5]).toBe(-7);
      expect(out[7]).toBe(-7);
    }
  });

  test('works on a plain array', () => {
    const out = [0, 0, 0];
    splatNormalInto(out, 0, 1, 0, 0, 0, 2, 1, 3);
    expectVec(out, [0, 1, 0]);
  });
});

describe('mergeSplatRelight', () => {
  test('defaults are off and share the hybrid light defaults', () => {
    const state = mergeSplatRelight();
    expect(state.enabled).toBe(false);
    expect(state.light).toEqual(mergeLight(DEFAULT_LIGHT));
    expect(state).toMatchObject({ ambient: DEFAULT_SPLAT_RELIGHT.ambient, amount: 1 });
  });

  test('merges the light partially and clamps the blend', () => {
    const a = mergeSplatRelight(DEFAULT_SPLAT_RELIGHT, { enabled: true, light: { type: 'point' }, amount: 3 });
    expect(a.light.type).toBe('point');
    expect(a.light.direction).toEqual([...DEFAULT_LIGHT.direction]);
    expect(a.amount).toBe(1);
    const b = mergeSplatRelight(a, { light: { intensity: 2 }, amount: -1, ambient: Number.NaN });
    expect(b.light).toMatchObject({ type: 'point', intensity: 2 });
    expect(b.amount).toBe(0);
    expect(b.ambient).toBe(DEFAULT_SPLAT_RELIGHT.ambient);
  });
});

describe('relightUniform / writeRelightParams', () => {
  test('disabled relight writes amount 0 (the shader early-out)', () => {
    expect(relightUniform(DEFAULT_SPLAT_RELIGHT).amount).toBe(0);
    expect(relightUniform({ ...DEFAULT_SPLAT_RELIGHT, enabled: true, amount: 0.5 }).amount).toBe(0.5);
  });

  test('packs into the 16-byte aligned struct layout', () => {
    const buf = new ArrayBuffer(64);
    const f32 = new Float32Array(buf);
    const u32 = new Uint32Array(buf);
    const u = relightUniform(
      { enabled: true, light: { type: 'point', position: [1, 2, 3], color: [1, 0.5, 0.25], intensity: 2 }, ambient: 0.3, amount: 0.75 },
      { showNormals: true },
    );
    writeRelightParams(f32, u32, 4, u);
    expect(Array.from(f32.slice(4, 7))).toEqual([1, 2, 3]);
    expect(u32[7]).toBe(LIGHT_TYPE.point);
    expect(Array.from(f32.slice(8, 11))).toEqual([2, 1, 0.5]);
    expect(f32[11]).toBeCloseTo(0.75, 6);
    expect(f32[12]).toBeCloseTo(0.3, 6);
    expect(u32[13]).toBe(RELIGHT_VIEW.normals);
  });

  test('a zero direction falls back to the default direction', () => {
    const u = relightUniform({ enabled: true, light: { direction: [0, 0, 0] } });
    expect(u.lightVec).toEqual([...DEFAULT_LIGHT.direction]);
  });
});

describe('shadeSplat (reference for relightSplat)', () => {
  const center = [0, 0, 0];
  const cam = [0, 5, 0];
  const up = [0, 1, 0];
  const on = (partial) => relightUniform({ enabled: true, ambient: 0, amount: 1, ...partial });

  test('relight off returns the colour unchanged', () => {
    expect(shadeSplat([0.2, 0.4, 0.6], up, center, cam, relightUniform(DEFAULT_SPLAT_RELIGHT))).toEqual([0.2, 0.4, 0.6]);
  });

  test('normal is flipped to face the camera', () => {
    expectVec(facingNormal([0, -1, 0], center, cam), [0, 1, 0]);
    // The splat's stored sign must not matter for shading.
    const u = on({ light: { direction: [0, -1, 0] } });
    expect(shadeSplat([0.5, 0.5, 0.5], [0, -1, 0], center, cam, u)).toEqual(shadeSplat([0.5, 0.5, 0.5], up, center, cam, u));
  });

  test('directional: Lambert in the light travel direction, plus ambient', () => {
    const head = shadeSplat([0.5, 0.5, 0.5], up, center, cam, on({ light: { direction: [0, -1, 0], intensity: 1 }, ambient: 0.2 }));
    expectVec(head, [0.6, 0.6, 0.6]); // 0.5 × (0.2 + 1)
    const grazing = shadeSplat([0.5, 0.5, 0.5], up, center, cam, on({ light: { direction: [1, 0, 0] }, ambient: 0.2 }));
    expectVec(grazing, [0.1, 0.1, 0.1]); // ambient only
    const behind = shadeSplat([0.5, 0.5, 0.5], up, center, cam, on({ light: { direction: [0, 1, 0] } }));
    expectVec(behind, [0, 0, 0]);
  });

  test('point light: direction to the light and 1/max(d², 1) falloff', () => {
    const near = shadeSplat([0.4, 0.4, 0.4], up, center, cam, on({ light: { type: 'point', position: [0, 0.5, 0] } }));
    expectVec(near, [0.4, 0.4, 0.4]); // d² < 1 clamps the falloff to 1
    const far = shadeSplat([0.4, 0.4, 0.4], up, center, cam, on({ light: { type: 'point', position: [0, 2, 0], intensity: 1 } }));
    expectVec(far, [0.1, 0.1, 0.1]); // 0.4 × 1/4
  });

  test('colour and intensity tint the light; output saturates', () => {
    const lit = shadeSplat([0.5, 0.5, 0.5], up, center, cam, on({ light: { direction: [0, -1, 0], color: [1, 0.5, 0], intensity: 4 } }));
    expectVec(lit, [1, 1, 0]); // 0.5×4 → 1, 0.5×2 → 1, 0
  });

  test('amount blends the original and relit colour', () => {
    const u = on({ light: { direction: [1, 0, 0] }, amount: 0.25 }); // relit = black
    expectVec(shadeSplat([0.8, 0.4, 0.2], up, center, cam, u), [0.6, 0.3, 0.15]);
  });

  test('normals view colours by the camera-facing normal, ignoring the light', () => {
    const u = relightUniform(DEFAULT_SPLAT_RELIGHT, { showNormals: true });
    expectVec(shadeSplat([0.1, 0.1, 0.1], [0, -1, 0], center, cam, u), [0.5, 1, 0.5]);
  });
});
