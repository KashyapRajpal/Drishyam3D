import fs from 'fs';
import path from 'path';
import {
  EFFECT_HEADER_FIELDS,
  EFFECT_HEADER_FLOATS,
  coerceParamValue,
  effectUniformFloats,
  packEffectParams,
  packEffectParamsInto,
  parseEffectPragmas,
  parseWgslParamsStruct,
} from '../scripts/engine/post/effect-pragmas.js';
import {
  BLUR_WEIGHT_FLOATS,
  MAX_BLUR_RADIUS,
  circleOfConfusion,
  gaussianHalfWeightsInto,
  gaussianWeights,
  linearizeDepth,
} from '../scripts/engine/post/gaussian.js';
import { createPerspectiveMatrix } from '../scripts/engine/matrix.js';
import { SHIPPED_EFFECTS, buildEffectCatalog, describeCatalog } from '../scripts/engine/post/effect-catalog.js';
import { PostChain, planPasses } from '../scripts/engine/post/post-chain.js';

const shaderDir = path.join(__dirname, '..', 'assets', 'shaders');
const read = (name) => fs.readFileSync(path.join(shaderDir, name), 'utf8');
const blur = read('post-blur.wgsl');
const dof = read('post-dof.wgsl');

describe('parseEffectPragmas', () => {
  test('parses label, passes, depth requirement and params', () => {
    const r = parseEffectPragmas([
      '//! effect My Effect',
      '//! passes 2',
      '//! requires depth',
      '//! param intensity float 1.0 0.0 2.0',
      '//! param taps int 4 1 16',
      '//! param flip bool 1',
    ].join('\n'));
    expect(r.label).toBe('My Effect');
    expect(r.passes).toBe(2);
    expect(r.requiresDepth).toBe(true);
    expect(r.params).toEqual([
      { name: 'intensity', type: 'float', default: 1, min: 0, max: 2, step: 0.02 },
      { name: 'taps', type: 'int', default: 4, min: 1, max: 16, step: 1 },
      { name: 'flip', type: 'bool', default: 1, min: 0, max: 1, step: 1 },
    ]);
  });

  test('clamps defaults into range and honours an explicit step', () => {
    const [p] = parseEffectPragmas('//! param a float 9 0 2 0.5').params;
    expect(p.default).toBe(2);
    expect(p.step).toBe(0.5);
  });

  test.each([
    ['//! param a vec3 1', /line 1.*unknown param type/],
    ['\n//! param a float x', /line 2.*must be a number/],
    ['//! param a float 1 5 2', /line 1.*greater than max/],
    ['//! param a float 1\n//! param a float 2', /line 2.*duplicate/],
    ['//! param a int 1.5 0 4', /integers/],
    ['//! param a bool 2', /bool default/],
    ['//! param texel float 1', /reserved/],
    ['//! param 9x float 1', /invalid param name/],
    ['//! passes 0', /passes/],
    ['//! requires color', /unknown requirement/],
    ['//! bogus', /unknown pragma/],
  ])('throws with a line number for %j', (src, message) => {
    expect(() => parseEffectPragmas(src)).toThrow(message);
  });

  test('ignores ordinary comments and non-pragma lines', () => {
    expect(parseEffectPragmas('// hi\nfn f() {}\n').params).toEqual([]);
  });
});

describe('packEffectParams', () => {
  const params = parseEffectPragmas('//! param a float 1 0 2\n//! param n int 3 0 9\n//! param b bool 0').params;

  test('lays out header then params in pragma order, padded to 16 bytes', () => {
    const out = packEffectParams(params, { a: 1.5, n: 7, b: true }, { texelX: 0.5, texelY: 0.25, dirX: 0, dirY: 1, near: 0.1, far: 50, width: 4, height: 8 });
    expect(out.length % 4).toBe(0);
    expect(Array.from(out.slice(0, EFFECT_HEADER_FLOATS))).toEqual([0.5, 0.25, 0, 1, expect.closeTo(0.1, 5), 50, 4, 8]);
    expect(Array.from(out.slice(EFFECT_HEADER_FLOATS, EFFECT_HEADER_FLOATS + 3))).toEqual([1.5, 7, 1]);
    expect(out.length).toBe(12);
  });

  test('uses defaults for missing values and clamps/rounds the rest', () => {
    const out = packEffectParams(params, { a: 99, n: 2.6 });
    expect(Array.from(out.slice(8, 11))).toEqual([2, 3, 0]);
    expect(coerceParamValue(params[1], NaN)).toBe(3);
  });

  test('packEffectParamsInto fills a reused array identically and zeroes stale padding', () => {
    const header = { texelX: 0.5, texelY: 0.25, dirX: 0, dirY: 1, near: 0.1, far: 50, width: 4, height: 8 };
    const values = { a: 1.5, n: 7, b: true };
    const out = new Float32Array(effectUniformFloats(params)).fill(9);
    expect(packEffectParamsInto(out, params, values, header)).toBe(out);
    expect(effectUniformFloats(params)).toBe(12);
    expect(out).toEqual(packEffectParams(params, values, header));
    expect(out[11]).toBe(0);
  });
});

describe('gaussianWeights', () => {
  test('is normalised and symmetric', () => {
    const w = gaussianWeights(2, 6);
    expect(w).toHaveLength(13);
    expect(w.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);
    for (let i = 0; i < 6; i++) expect(w[i]).toBeCloseTo(w[12 - i], 12);
    expect(w[6]).toBe(Math.max(...w));
  });
  test('sigma 0 or radius 0 is the identity', () => {
    expect(gaussianWeights(0, 5)).toEqual([1]);
    expect(gaussianWeights(2, 0)).toEqual([1]);
  });
  test('radius is clamped to MAX_BLUR_RADIUS', () => {
    expect(gaussianWeights(4, 1000)).toHaveLength(2 * MAX_BLUR_RADIUS + 1);
  });
});

describe('gaussianHalfWeightsInto', () => {
  test('writes the one-sided half and zeroes the rest of the block', () => {
    const out = new Float32Array(BLUR_WEIGHT_FLOATS).fill(9);
    expect(gaussianHalfWeightsInto(out, 2, 4)).toBe(out);
    expect(Array.from(out.slice(0, 5))).toEqual(gaussianWeights(2, 4).slice(4).map(Math.fround));
    expect(out.slice(5).every((v) => v === 0)).toBe(true);
  });
  test('the identity kernel writes [1, 0, ...]', () => {
    const out = new Float32Array(BLUR_WEIGHT_FLOATS).fill(9);
    gaussianHalfWeightsInto(out, 0, 4);
    expect(out[0]).toBe(1);
    expect(out.slice(1).every((v) => v === 0)).toBe(true);
  });
});

describe('depth and circle of confusion', () => {
  const near = 0.1, far = 100;
  // Reproduces what the GPU stores: matrix.js clip z / w, passed through unchanged.
  const stored = (dist) => {
    const m = createPerspectiveMatrix(1, 1, near, far);
    const z = m[10] * -dist + m[14];
    return z / dist;
  };
  test('linearizeDepth inverts createPerspectiveMatrix', () => {
    for (const d of [0.1, 0.5, 2, 5, 37, 100]) {
      expect(linearizeDepth(stored(d), near, far)).toBeCloseTo(d, 3);
    }
  });
  test('maps the clear value to the far plane', () => {
    expect(linearizeDepth(1, near, far)).toBeCloseTo(far, 6);
  });
  test('circleOfConfusion is zero in the focus band, grows, and clamps', () => {
    expect(circleOfConfusion(5, 5, 1, 4, 8)).toBe(0);
    expect(circleOfConfusion(5.9, 5, 1, 4, 8)).toBe(0);
    expect(circleOfConfusion(6.5, 5, 1, 4, 8)).toBeCloseTo(2);
    expect(circleOfConfusion(1, 5, 1, 4, 8)).toBe(8);
    expect(circleOfConfusion(1000, 5, 1, 4, 8)).toBe(8);
  });
});

describe('shipped effect shaders', () => {
  const sources = { postBlurWgsl: blur, postDofWgsl: dof };

  // Fields after the authored params that come from a derived block (effect-catalog.js `derived`).
  const DERIVED_FIELDS = { blur: ['weights'], dof: [] };

  test.each(SHIPPED_EFFECTS.map((e) => [e.id, sources[e.source]]))('%s: struct Params matches the pragma order', (id, src) => {
    const fields = parseWgslParamsStruct(src).map((f) => f.name);
    const { params } = parseEffectPragmas(src);
    expect(fields).toEqual([...EFFECT_HEADER_FIELDS, ...params.map((p) => p.name), ...DERIVED_FIELDS[id]]);
  });

  test('the WGSL header fields are vec4<f32>, params are f32, and the derived block is HalfKernel', () => {
    for (const src of Object.values(sources)) {
      const types = parseWgslParamsStruct(src).map((f) => f.type);
      const count = parseEffectPragmas(src).params.length;
      expect(types.slice(0, EFFECT_HEADER_FIELDS.length).every((t) => t === 'vec4<f32>')).toBe(true);
      expect(types.slice(EFFECT_HEADER_FIELDS.length, EFFECT_HEADER_FIELDS.length + count).every((t) => t === 'f32')).toBe(true);
    }
    expect(parseWgslParamsStruct(blur).at(-1)).toEqual({ name: 'weights', type: 'HalfKernel' });
    expect(blur).toMatch(/alias\s+HalfKernel\s*=\s*array<vec4<f32>,\s*9>\s*;/);
  });

  test('MAX_BLUR_RADIUS is shared by JS and WGSL and bounds the radius param', () => {
    expect(Number(/const\s+MAX_BLUR_RADIUS\s*:\s*i32\s*=\s*(\d+)/.exec(blur)[1])).toBe(MAX_BLUR_RADIUS);
    expect(parseEffectPragmas(blur).params.find((p) => p.name === 'radius').max).toBe(MAX_BLUR_RADIUS);
  });

  test('blur is two passes without depth; dof needs depth and declares binding 2', () => {
    expect(parseEffectPragmas(blur)).toMatchObject({ passes: 2, requiresDepth: false });
    expect(parseEffectPragmas(dof)).toMatchObject({ passes: 1, requiresDepth: true });
    expect(blur).not.toMatch(/@binding\(2\)/);
    expect(dof).toMatch(/@binding\(2\)\s+var depthTex\s*:\s*texture_depth_2d/);
  });

  test('every effect has a fragment entry point (vs_main is the shared snippet)', () => {
    for (const src of Object.values(sources)) {
      expect(src).toMatch(/fn fs_main/);
    }
  });

  test('buildEffectCatalog parses the shipped set and reports bad shaders', () => {
    const catalog = buildEffectCatalog(sources);
    expect(catalog.map((e) => [e.id, e.label])).toEqual([['blur', 'Gaussian Blur'], ['dof', 'Depth of Field']]);
    const errors = [];
    expect(buildEffectCatalog({ postBlurWgsl: '//! param a nope 1' }, (e) => errors.push(e))).toEqual([]);
    expect(errors).toHaveLength(1);
  });
});

describe('planPasses / PostChain', () => {
  const catalog = buildEffectCatalog({ postBlurWgsl: blur, postDofWgsl: dof });
  const stack = [
    { id: 'dof', enabled: true, params: {} },
    { id: 'blur', enabled: true, params: {} },
    { id: 'ghost', enabled: true, params: {} },
  ];

  test('expands multi-pass effects in stack order and skips unknown ones', () => {
    const plan = planPasses(stack, catalog, { hasDepth: true });
    expect(plan.map((p) => `${p.effect.id}:${p.index}`)).toEqual(['dof:0', 'blur:0', 'blur:1']);
  });

  test('drops depth-requiring effects without depth and ignores disabled ones', () => {
    expect(planPasses(stack, catalog, { hasDepth: false }).map((p) => p.effect.id)).toEqual(['blur', 'blur']);
    expect(planPasses([{ id: 'blur', enabled: false }], catalog, { hasDepth: true })).toEqual([]);
  });

  function fakeDevice() {
    const log = { passes: [], writes: [], textures: [] };
    const pass = { setPipeline: jest.fn(), setBindGroup: jest.fn(), draw: jest.fn(), end: jest.fn() };
    const device = {
      createShaderModule: jest.fn(() => ({})),
      createRenderPipeline: jest.fn(() => ({ getBindGroupLayout: () => ({}) })),
      createBuffer: jest.fn(({ size }) => ({ size, destroy: jest.fn() })),
      createBindGroup: jest.fn(({ entries }) => ({ entries })),
      createTexture: jest.fn(() => { const id = log.textures.length; const t = { createView: jest.fn(() => ({ t: id })), destroy: jest.fn() }; log.textures.push(t); return t; }),
      queue: { writeBuffer: jest.fn((b, o, d) => log.writes.push(d.slice())) },
    };
    const encoder = { beginRenderPass: jest.fn((d) => { log.passes.push(d); return pass; }) };
    return { device, encoder, log, pass };
  }

  beforeAll(() => {
    global.GPUTextureUsage = { RENDER_ATTACHMENT: 16, TEXTURE_BINDING: 4 };
    global.GPUBufferUsage = { UNIFORM: 64, COPY_DST: 8 };
  });

  test('isActive requires an enabled, usable effect', () => {
    const { device } = fakeDevice();
    const chain = new PostChain(device, 'bgra8unorm');
    chain.setCatalog(catalog);
    expect(chain.isActive({ hasDepth: true })).toBe(false);
    chain.setStack([{ id: 'dof', enabled: true, params: {} }]);
    expect(chain.isActive({ hasDepth: true })).toBe(true);
    expect(chain.isActive({ hasDepth: false })).toBe(false);
  });

  test('chains passes through ping-pong textures and ends on the target', () => {
    const { device, encoder, log } = fakeDevice();
    const chain = new PostChain(device, 'bgra8unorm');
    chain.setCatalog(catalog);
    chain.setStack([{ id: 'blur', enabled: true, params: { radius: 5 } }, { id: 'dof', enabled: true, params: {} }]);
    const ok = chain.record(encoder, { sourceView: 'src', depthView: 'depth', targetView: 'swap', width: 64, height: 32, near: 0.1, far: 100 });
    expect(ok).toBe(true);
    expect(log.passes.map((p) => p.colorAttachments[0].view)).toEqual([{ t: 0 }, { t: 1 }, 'swap']);
    // Per-pass uniforms: H then V direction in texel.zw, radius after the 8-float header.
    expect(Array.from(log.writes[0].slice(0, 4))).toEqual([1 / 64, 1 / 32, 1, 0]);
    expect(Array.from(log.writes[1].slice(2, 4))).toEqual([0, 1]);
    expect(log.writes[0][EFFECT_HEADER_FLOATS]).toBe(5);
    // DoF (last) binds the depth view; blur does not.
    const bindEntries = device.createBindGroup.mock.calls.map(([d]) => d.entries.length);
    expect(bindEntries).toEqual([2, 2, 3]);
    chain.destroy();
    expect(log.textures.every((t) => t.destroy.mock.calls.length === 1)).toBe(true);
  });

  test('a single pass reads the source directly and needs no ping-pong textures', () => {
    const { device, encoder, log } = fakeDevice();
    const chain = new PostChain(device, 'bgra8unorm');
    chain.setCatalog(catalog);
    chain.setStack([{ id: 'dof', enabled: true, params: {} }]);
    chain.record(encoder, { sourceView: 'src', depthView: 'd', targetView: 'swap', width: 8, height: 8, near: 1, far: 9 });
    expect(log.textures).toHaveLength(0);
    expect(device.createBindGroup.mock.calls[0][0].entries[1].resource).toBe('src');
    expect(log.passes[0].colorAttachments[0].view).toBe('swap');
  });

  test('records nothing (no crash) when no pass is usable, and survives a compile failure', () => {
    const { device, encoder } = fakeDevice();
    const chain = new PostChain(device, 'bgra8unorm');
    chain.setCatalog(catalog);
    chain.setStack([{ id: 'dof', enabled: true, params: {} }]);
    expect(chain.record(encoder, { sourceView: 's', depthView: null, targetView: 't', width: 8, height: 8, near: 1, far: 9 })).toBe(false);
    device.createRenderPipeline.mockImplementation(() => { throw new Error('bad wgsl'); });
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    chain.setStack([{ id: 'blur', enabled: true, params: {} }]);
    expect(chain.record(encoder, { sourceView: 's', depthView: null, targetView: 't', width: 8, height: 8, near: 1, far: 9 })).toBe(false);
    spy.mockRestore();
  });

  /** GPU object creations and uploads so far, for before/after comparisons. */
  function counts(device) {
    return {
      bindGroups: device.createBindGroup.mock.calls.length,
      textures: device.createTexture.mock.calls.length,
      views: device.createTexture.mock.results.reduce((n, r) => n + r.value.createView.mock.calls.length, 0),
      buffers: device.createBuffer.mock.calls.length,
      pipelines: device.createRenderPipeline.mock.calls.length,
      writes: device.queue.writeBuffer.mock.calls.length,
    };
  }

  const blurOnly = (radius = 5) => [{ id: 'blur', enabled: true, params: { radius } }];
  const frameArgs = { sourceView: 'src', depthView: null, width: 64, height: 32, near: 0.1, far: 100 };

  test('an unchanged stack creates no GPU objects after warm-up; each frame still draws to its own target', () => {
    const { device, encoder, log } = fakeDevice();
    const chain = new PostChain(device, 'bgra8unorm');
    chain.setCatalog(catalog);
    chain.setStack([{ id: 'blur', enabled: true, params: { radius: 5 } }, { id: 'dof', enabled: true, params: {} }]);
    const record = (targetView) => chain.record(encoder, { ...frameArgs, depthView: 'depth', targetView });
    expect(record({ swap: 0 })).toBe(true);
    const warm = counts(device);
    expect(warm.bindGroups).toBe(3);
    for (let i = 1; i <= 4; i++) {
      const target = { swap: i };
      expect(record(target)).toBe(true);
      expect(log.passes[log.passes.length - 1].colorAttachments[0].view).toBe(target);
    }
    expect(counts(device)).toEqual(warm);
  });

  test('a parameter change re-uploads uniforms but keeps every bind group', () => {
    const { device, encoder, log } = fakeDevice();
    const chain = new PostChain(device, 'bgra8unorm');
    chain.setCatalog(catalog);
    chain.setStack(blurOnly(5));
    chain.record(encoder, { ...frameArgs, targetView: 'swap' });
    const warm = counts(device);
    chain.setStack(blurOnly(9));
    chain.record(encoder, { ...frameArgs, targetView: 'swap' });
    expect(counts(device)).toEqual({ ...warm, writes: warm.writes + 2 });
    expect(log.writes[log.writes.length - 1][EFFECT_HEADER_FLOATS]).toBe(9);
  });

  test('a resize recreates the ping-pong views and rebuilds only the bind group that reads them', () => {
    const { device, encoder, log } = fakeDevice();
    const chain = new PostChain(device, 'bgra8unorm');
    chain.setCatalog(catalog);
    chain.setStack(blurOnly());
    chain.record(encoder, { ...frameArgs, targetView: 'swap' });
    const warm = counts(device);
    chain.record(encoder, { ...frameArgs, width: 128, height: 64, targetView: 'swap' });
    expect(counts(device)).toEqual({
      ...warm,
      textures: warm.textures + 2,
      views: warm.views + 2,
      bindGroups: warm.bindGroups + 1,
      writes: warm.writes + 2,
    });
    expect(log.writes[log.writes.length - 1][6]).toBe(128);
  });

  test('a new source view rebuilds only the first pass bind group', () => {
    const { device, encoder } = fakeDevice();
    const chain = new PostChain(device, 'bgra8unorm');
    chain.setCatalog(catalog);
    chain.setStack(blurOnly());
    chain.record(encoder, { ...frameArgs, targetView: 'swap' });
    const warm = counts(device);
    chain.record(encoder, { ...frameArgs, sourceView: 'src2', targetView: 'swap' });
    expect(counts(device)).toEqual({ ...warm, bindGroups: warm.bindGroups + 1 });
  });

  test('a new depth view rebuilds only passes that bind depth', () => {
    const { device, encoder } = fakeDevice();
    const chain = new PostChain(device, 'bgra8unorm');
    chain.setCatalog(catalog);
    chain.setStack([{ id: 'dof', enabled: true, params: {} }]);
    chain.record(encoder, { ...frameArgs, depthView: 'd1', targetView: 'swap' });
    const warm = counts(device);
    chain.record(encoder, { ...frameArgs, depthView: 'd2', targetView: 'swap' });
    expect(counts(device)).toEqual({ ...warm, bindGroups: warm.bindGroups + 1, writes: warm.writes });
    chain.setStack(blurOnly());
    chain.record(encoder, { ...frameArgs, depthView: 'd3', targetView: 'swap' });
    const blurWarm = counts(device);
    chain.record(encoder, { ...frameArgs, depthView: 'd4', targetView: 'swap' });
    expect(counts(device)).toEqual(blurWarm);
  });

  test('a stack change to a different effect rebuilds the slot whose pipeline changed', () => {
    const { device, encoder } = fakeDevice();
    const chain = new PostChain(device, 'bgra8unorm');
    chain.setCatalog(catalog);
    chain.setStack(blurOnly());
    chain.record(encoder, { ...frameArgs, targetView: 'swap' });
    const warm = counts(device);
    chain.setStack([{ id: 'dof', enabled: true, params: {} }]);
    chain.record(encoder, { ...frameArgs, depthView: 'depth', targetView: 'swap' });
    // dof compiles its pipeline on first use; the single slot is rebuilt, no ping-pong.
    expect(counts(device)).toEqual({ ...warm, pipelines: warm.pipelines + 1, bindGroups: warm.bindGroups + 1, writes: warm.writes + 1 });
    expect(device.createBindGroup.mock.calls.at(-1)[0].entries).toHaveLength(3);
  });

  test('a new catalog recompiles pipelines and rebuilds every bind group and upload', () => {
    const { device, encoder } = fakeDevice();
    const chain = new PostChain(device, 'bgra8unorm');
    chain.setCatalog(catalog);
    chain.setStack(blurOnly());
    chain.record(encoder, { ...frameArgs, targetView: 'swap' });
    const warm = counts(device);
    chain.setCatalog(catalog);
    chain.record(encoder, { ...frameArgs, targetView: 'swap' });
    expect(counts(device)).toEqual({ ...warm, pipelines: warm.pipelines + 1, bindGroups: warm.bindGroups + 2, writes: warm.writes + 2 });
  });

  test('the usable plan is memoised per depth availability', () => {
    const { device } = fakeDevice();
    const chain = new PostChain(device, 'bgra8unorm');
    chain.setCatalog(catalog);
    chain.setStack([{ id: 'dof', enabled: true, params: {} }]);
    expect(chain.isActive({ hasDepth: false })).toBe(false);
    expect(chain.isActive({ hasDepth: true })).toBe(true);
    expect(chain.isActive({ hasDepth: false })).toBe(false);
    expect(chain.isActive({ hasDepth: true })).toBe(true);
  });

  test('setStack copies its input: later caller mutation does not reach the recorded passes', () => {
    const { device, encoder, log } = fakeDevice();
    const chain = new PostChain(device, 'bgra8unorm');
    chain.setCatalog(catalog);
    const stack = blurOnly(5);
    chain.setStack(stack);
    stack[0].enabled = false;
    stack[0].params.radius = 20;
    expect(chain.record(encoder, { ...frameArgs, targetView: 'swap' })).toBe(true);
    expect(log.passes).toHaveLength(2);
    expect(log.writes[0][EFFECT_HEADER_FLOATS]).toBe(5);
  });

  /** f32 kernel the old shader computed per tap: exp(-i*i * inv2s2), normalised by the tap sum. */
  function shaderKernelF32(sigma, radius) {
    const f = Math.fround;
    const s = f(sigma);
    const inv2s2 = f(1 / f(f(2 * s) * s));
    const taps = [];
    for (let i = -radius; i <= radius; i++) taps.push(f(Math.exp(f(f(-(i * i)) * inv2s2))));
    let sum = 0;
    for (const w of taps) sum = f(sum + w);
    return taps.map((w) => f(w / sum));
  }

  test('the uploaded kernel is within 1 f32 ulp of the old per-tap f32 math, far below 8-bit', () => {
    let maxDiff = 0;
    let maxSumDiff = 0;
    for (const sigma of [0.1, 0.3, 1, 2.5, 7.3, 16]) {
      for (let radius = 1; radius <= MAX_BLUR_RADIUS; radius++) {
        const js = gaussianWeights(sigma, radius).map(Math.fround);
        const gpu = shaderKernelF32(sigma, radius);
        let sumDiff = 0;
        js.forEach((w, i) => {
          maxDiff = Math.max(maxDiff, Math.abs(w - gpu[i]));
          sumDiff += Math.abs(w - gpu[i]);
        });
        maxSumDiff = Math.max(maxSumDiff, sumDiff);
      }
    }
    expect(maxDiff).toBeLessThanOrEqual(2 ** -23);
    // Worst case over a full 0..255 swing across every tap is well under one code value.
    expect(maxSumDiff * 255).toBeLessThan(0.5);
  });

  test('blur uploads the one-sided kernel from gaussianWeights after the params', () => {
    const { device, encoder, log } = fakeDevice();
    const chain = new PostChain(device, 'bgra8unorm');
    chain.setCatalog(catalog);
    chain.setStack([{ id: 'blur', enabled: true, params: { radius: 5, sigma: 2 } }]);
    chain.record(encoder, { ...frameArgs, targetView: 'swap' });
    const upload = log.writes[0];
    // 8 header + 2 params, padded to 12, then the kernel: the WGSL `weights` field sits at byte 48.
    expect(upload).toHaveLength(12 + BLUR_WEIGHT_FLOATS);
    expect(device.createBuffer.mock.calls.at(-1)[0].size).toBe(upload.length * 4);
    expect(upload[EFFECT_HEADER_FLOATS]).toBe(5);
    expect(upload[EFFECT_HEADER_FLOATS + 1]).toBe(2);
    expect(Array.from(upload.slice(12, 18))).toEqual(gaussianWeights(2, 5).slice(5).map(Math.fround));
    expect(upload.slice(18).every((v) => v === 0)).toBe(true);
  });

  test('the full radius fills all 33 one-sided slots; identity kernels upload [1, 0, ...]', () => {
    const { device, encoder, log } = fakeDevice();
    const chain = new PostChain(device, 'bgra8unorm');
    chain.setCatalog(catalog);
    chain.setStack([{ id: 'blur', enabled: true, params: { radius: 32, sigma: 6 } }]);
    chain.record(encoder, { ...frameArgs, targetView: 'swap' });
    expect(Array.from(log.writes[0].slice(12, 12 + MAX_BLUR_RADIUS + 1))).toEqual(gaussianWeights(6, 32).slice(32).map(Math.fround));
    chain.setStack([{ id: 'blur', enabled: true, params: { radius: 0, sigma: 6 } }]);
    chain.record(encoder, { ...frameArgs, targetView: 'swap' });
    expect(Array.from(log.writes.at(-1).slice(12))).toEqual([1, ...new Array(BLUR_WEIGHT_FLOATS - 1).fill(0)]);
    chain.setStack([{ id: 'blur', enabled: true, params: { radius: 4, sigma: 0 } }]);
    chain.record(encoder, { ...frameArgs, targetView: 'swap' });
    expect(Array.from(log.writes.at(-1).slice(12))).toEqual([1, ...new Array(BLUR_WEIGHT_FLOATS - 1).fill(0)]);
  });

  test('the kernel is uploaded only when radius or sigma changes, not on an unchanged frame', () => {
    const { device, encoder, log } = fakeDevice();
    const chain = new PostChain(device, 'bgra8unorm');
    chain.setCatalog(catalog);
    const blurWith = (radius, sigma) => [{ id: 'blur', enabled: true, params: { radius, sigma } }];
    chain.setStack(blurWith(5, 2));
    chain.record(encoder, { ...frameArgs, targetView: 'swap' });
    const warm = counts(device);
    chain.record(encoder, { ...frameArgs, targetView: 'swap' });
    expect(counts(device)).toEqual(warm);

    chain.setStack(blurWith(9, 2));
    chain.record(encoder, { ...frameArgs, targetView: 'swap' });
    expect(counts(device)).toEqual({ ...warm, writes: warm.writes + 2 });
    expect(Array.from(log.writes.at(-1).slice(12, 22))).toEqual(gaussianWeights(2, 9).slice(9).map(Math.fround));

    chain.setStack(blurWith(9, 3));
    chain.record(encoder, { ...frameArgs, targetView: 'swap' });
    expect(Array.from(log.writes.at(-1).slice(12, 22))).toEqual(gaussianWeights(3, 9).slice(9).map(Math.fround));
  });

  test('dof keeps its header + params uniform (no derived block) and its bind groups', () => {
    const { device, encoder, log } = fakeDevice();
    const chain = new PostChain(device, 'bgra8unorm');
    chain.setCatalog(catalog);
    chain.setStack([{ id: 'dof', enabled: true, params: { focusDistance: 7 } }]);
    chain.record(encoder, { ...frameArgs, depthView: 'd', targetView: 'swap' });
    expect(catalog.find((e) => e.id === 'dof').derived).toBeNull();
    expect(log.writes[0]).toHaveLength(12);
    expect(log.writes[0][EFFECT_HEADER_FLOATS]).toBe(7);
    expect(device.createBuffer.mock.calls.at(-1)[0].size).toBe(48);
  });

  test('gpuTimer: each pass gets a post-<effectId> span; spans past the budget leave that pass untimed', () => {
    const { device, encoder, log } = fakeDevice();
    const chain = new PostChain(device, 'bgra8unorm');
    chain.setCatalog(catalog);
    chain.setStack([{ id: 'blur', enabled: true, params: {} }, { id: 'dof', enabled: true, params: {} }]);
    const granted = [];
    const gpuTimer = {
      span: jest.fn((name) => {
        if (granted.length >= 2) return null;
        const writes = { name };
        granted.push(writes);
        return writes;
      }),
    };
    chain.record(encoder, { ...frameArgs, depthView: 'depth', targetView: 'swap', gpuTimer });
    expect(gpuTimer.span.mock.calls.map(([name]) => name)).toEqual(['post-blur', 'post-blur', 'post-dof']);
    expect(log.passes.map((p) => p.timestampWrites)).toEqual([granted[0], granted[1], undefined]);
  });

  test('without a gpuTimer no pass carries timestampWrites', () => {
    const { device, encoder, log } = fakeDevice();
    const chain = new PostChain(device, 'bgra8unorm');
    chain.setCatalog(catalog);
    chain.setStack(blurOnly());
    chain.record(encoder, { ...frameArgs, targetView: 'swap' });
    chain.record(encoder, { ...frameArgs, targetView: 'swap', gpuTimer: null });
    expect(log.passes).toHaveLength(4);
    expect(log.passes.every((p) => !('timestampWrites' in p))).toBe(true);
  });

  test('describeCatalog returns copies that cannot change the catalog the chain uses', () => {
    const before = JSON.stringify(catalog);
    const described = describeCatalog(catalog);
    described[0].params[0].default = 99;
    described[0].params.push({ name: 'extra' });
    described[0].label = 'changed';
    expect(JSON.stringify(catalog)).toBe(before);
    expect(describeCatalog(catalog)[0].params[0].default).toBe(catalog[0].params[0].default);
  });
});
