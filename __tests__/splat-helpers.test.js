import {
  packSplats,
  SPLAT_FLOATS,
  SPLAT_STRIDE,
  createSplatStorageBuffer,
  createShStorageBuffer,
  createSplatRenderPipeline,
  createSplatDebugPipeline,
  createSortPipelines,
  shBytesPerSplat,
  fitShDegree,
  packShCoeffs,
  withSplatSh,
  mirrorPackedSplatsY,
  mirrorShCoeffsY,
  packedSplatCenters,
} from '../scripts/engine/splat-helpers.js';
import { mirrorYInPlace, SH_REST_PER_CHANNEL } from '../scripts/engine/ply-loader.js';
import { SPLAT_NORMAL_SLOTS, splatNormal } from '../scripts/engine/splat-relight.js';

// Single-splat parsed input with identity rotation; scale varies per test.
function oneSplat({ scale = [1, 1, 1] } = {}) {
  return {
    positions: new Float32Array([1, 2, 3]),
    colors: new Float32Array([0.1, 0.2, 0.3]),
    opacities: new Float32Array([0.5]),
    scales: new Float32Array(scale),
    rotations: new Float32Array([1, 0, 0, 0]), // identity quaternion (w,x,y,z)
    count: 1,
  };
}

describe('packSplats', () => {
  test('packs position, color, opacity at the right offsets', () => {
    const packed = packSplats(oneSplat());
    expect(packed.length).toBe(SPLAT_FLOATS);
    expect(packed.byteLength).toBe(SPLAT_STRIDE);

    expect(Array.from(packed.slice(0, 3))).toEqual([1, 2, 3]); // position
    expect(packed[4]).toBeCloseTo(0.1, 6);
    expect(packed[5]).toBeCloseTo(0.2, 6);
    expect(packed[6]).toBeCloseTo(0.3, 6);
    expect(packed[7]).toBeCloseTo(0.5, 6); // opacity
  });

  test('identity rotation + unit scale -> identity covariance', () => {
    const packed = packSplats(oneSplat());
    // σxx,σxy,σxz
    expect(packed[8]).toBeCloseTo(1, 6);
    expect(packed[9]).toBeCloseTo(0, 6);
    expect(packed[10]).toBeCloseTo(0, 6);
    // σyy,σyz,σzz
    expect(packed[12]).toBeCloseTo(1, 6);
    expect(packed[13]).toBeCloseTo(0, 6);
    expect(packed[14]).toBeCloseTo(1, 6);
  });

  test('anisotropic scale squares into the diagonal covariance', () => {
    const packed = packSplats(oneSplat({ scale: [2, 1, 3] }));
    expect(packed[8]).toBeCloseTo(4, 6);  // σxx = 2²
    expect(packed[12]).toBeCloseTo(1, 6); // σyy = 1²
    expect(packed[14]).toBeCloseTo(9, 6); // σzz = 3²
    // off-diagonals stay zero for identity rotation
    expect(packed[9]).toBeCloseTo(0, 6);
    expect(packed[13]).toBeCloseTo(0, 6);
  });

  test('pad lanes hold the normal: the shortest scale axis', () => {
    const packed = packSplats(oneSplat({ scale: [2, 1, 3] }));
    expect(packed[3]).toBeCloseTo(0, 6);  // identity rotation, flattest axis is y
    expect(packed[11]).toBeCloseTo(1, 6);
    expect(packed[15]).toBeCloseTo(0, 6);
  });

  test('normals do not disturb position, colour or covariance', () => {
    const packed = packSplats(oneSplat({ scale: [2, 1, 3] }));
    expect(Array.from(packed.subarray(0, 3))).toEqual([1, 2, 3]);
    expect(packed[7]).toBeCloseTo(0.5, 6);
    expect(packed[8]).toBeCloseTo(4, 6);
  });
});

describe('withSplatSh', () => {
  test('appends both snippets and requires each', () => {
    expect(withSplatSh('A', 'B', 'C')).toBe('A\nB\nC');
    expect(() => withSplatSh('A', undefined, 'C')).toThrow(/splat-sh\.wgsl/);
    expect(() => withSplatSh('A', 'B', undefined)).toThrow(/splat-relight\.wgsl/);
  });
});

describe('GPU resource helpers (mocked device)', () => {
  let device;
  const buffers = [];
  const pipelines = [];

  beforeEach(() => {
    buffers.length = 0;
    pipelines.length = 0;
    global.GPUBufferUsage = {
      STORAGE: 0x80,
      COPY_DST: 0x08,
      COPY_SRC: 0x04,
      UNIFORM: 0x40,
    };
    device = {
      createBuffer: jest.fn((desc) => { const b = { desc, destroy: jest.fn() }; buffers.push(b); return b; }),
      createShaderModule: jest.fn((desc) => ({ desc })),
      createRenderPipeline: jest.fn((desc) => { pipelines.push(desc); return { desc }; }),
      createComputePipeline: jest.fn((desc) => { pipelines.push(desc); return { desc }; }),
      queue: { writeBuffer: jest.fn() },
    };
  });

  test('createSplatStorageBuffer uses STORAGE|COPY_DST|COPY_SRC and uploads data', () => {
    const packed = packSplats(oneSplat());
    const buf = createSplatStorageBuffer(device, packed);
    expect(buf.desc.size).toBe(packed.byteLength);
    expect(buf.desc.usage & GPUBufferUsage.STORAGE).toBeTruthy();
    expect(buf.desc.usage & GPUBufferUsage.COPY_DST).toBeTruthy();
    expect(buf.desc.usage & GPUBufferUsage.COPY_SRC).toBeTruthy();
    expect(device.queue.writeBuffer).toHaveBeenCalledWith(buf, 0, packed);
  });

  test('createShStorageBuffer uses STORAGE|COPY_DST|COPY_SRC, with a placeholder when empty', () => {
    const sh = new Float32Array(15 * 3);
    const buf = createShStorageBuffer(device, sh);
    expect(buf.desc.size).toBe(sh.byteLength);
    expect(buf.desc.usage & GPUBufferUsage.STORAGE).toBeTruthy();
    expect(buf.desc.usage & GPUBufferUsage.COPY_DST).toBeTruthy();
    expect(buf.desc.usage & GPUBufferUsage.COPY_SRC).toBeTruthy();
    expect(device.queue.writeBuffer).toHaveBeenCalledWith(buf, 0, sh);

    const empty = createShStorageBuffer(device, null);
    expect(empty.desc.size).toBe(16);
  });

  test('createSplatRenderPipeline is a blended triangle-strip with no depth', () => {
    createSplatRenderPipeline(device, 'WGSL', 'bgra8unorm');
    const desc = pipelines[0];
    expect(desc.primitive.topology).toBe('triangle-strip');
    expect(desc.depthStencil).toBeUndefined();
    expect(desc.fragment.targets[0].blend).toBeDefined();
    expect(desc.fragment.targets[0].format).toBe('bgra8unorm');
  });

  test('createSplatDebugPipeline is a point-list with no blend', () => {
    createSplatDebugPipeline(device, 'WGSL', 'bgra8unorm');
    const desc = pipelines[0];
    expect(desc.primitive.topology).toBe('point-list');
    expect(desc.vertex.entryPoint).toBe('vs_debug_points');
    expect(desc.fragment.targets[0].blend).toBeUndefined();
  });

  test('createSortPipelines builds the compute_keys pipeline only', () => {
    const pipelines = createSortPipelines(device, 'WGSL');
    expect(Object.keys(pipelines)).toEqual(['keys']);
    expect(device.createComputePipeline).toHaveBeenCalledTimes(1);
    expect(pipelines.keys.desc.compute.entryPoint).toBe('compute_keys');
  });
});

describe('shBytesPerSplat', () => {
  test.each([[0, 0], [1, 36], [2, 96], [3, 180]])(
    'degree %i costs %i bytes per splat', (degree, expected) => {
      expect(shBytesPerSplat(degree)).toBe(expected);
    });
});

describe('fitShDegree', () => {
  const LIMIT_128MB = 128 * 1024 * 1024;

  test('keeps the requested degree when it fits', () => {
    expect(fitShDegree(3, 100_000, LIMIT_128MB)).toBe(3);
  });

  test('degrades rather than exceeding the storage-binding limit', () => {
    // Degree 3 at 180 B/splat needs ~180 MB for 1M splats, over the 128 MB limit.
    const degree = fitShDegree(3, 1_000_000, LIMIT_128MB);
    expect(degree).toBeLessThan(3);
    expect(1_000_000 * shBytesPerSplat(degree)).toBeLessThanOrEqual(LIMIT_128MB);
  });

  test('never raises the degree above what the file provides', () => {
    expect(fitShDegree(1, 10, LIMIT_128MB)).toBe(1);
    expect(fitShDegree(0, 10, LIMIT_128MB)).toBe(0);
  });

  test('falls back to 0 when even degree 1 will not fit', () => {
    expect(fitShDegree(3, 1_000_000, 1024)).toBe(0);
  });
});

describe('packShCoeffs', () => {
  // Two splats, degree 2 (8 coefficients x rgb = 24 floats each).
  const source = new Float32Array(48);
  for (let i = 0; i < 48; i++) source[i] = i;

  test('returns the input untouched when degrees match', () => {
    expect(packShCoeffs(source, 2, 2, 2)).toBe(source);
  });

  test('truncates to the lower degree, preserving per-splat blocks', () => {
    // Degree 1 keeps the first 3 coefficients (9 floats) of each splat's 24.
    const out = packShCoeffs(source, 2, 2, 1);
    expect(out).toHaveLength(18);
    expect(Array.from(out.subarray(0, 9))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    // Splat 1's block starts at source offset 24, not 9.
    expect(Array.from(out.subarray(9, 18))).toEqual([24, 25, 26, 27, 28, 29, 30, 31, 32]);
  });

  test('returns null when the target degree is 0 or there is no data', () => {
    expect(packShCoeffs(source, 2, 2, 0)).toBeNull();
    expect(packShCoeffs(null, 2, 2, 3)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Shared fixtures for the oracle and mirror tests below.
// ---------------------------------------------------------------------------

/** Seeded LCG returning floats in [0, 1), so the fixtures are reproducible. */
function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/**
 * Random parsed-cloud shape (no bounds, no SH unless given). Scales include
 * exact ties now and then, to exercise the axis tie-break; rotations are not
 * normalized, to exercise the raw-quaternion path.
 */
function randomCloud(count, rng, { degree = 0 } = {}) {
  const f = (lo, hi) => lo + (hi - lo) * rng();
  const positions = new Float32Array(count * 3);
  const colors = new Float32Array(count * 3);
  const opacities = new Float32Array(count);
  const scales = new Float32Array(count * 3);
  const rotations = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    for (let k = 0; k < 3; k++) {
      positions[i * 3 + k] = f(-5, 5);
      colors[i * 3 + k] = rng();
      scales[i * 3 + k] = rng() < 0.2 ? 0.5 : f(0.001, 2);
    }
    opacities[i] = rng();
    for (let k = 0; k < 4; k++) rotations[i * 4 + k] = f(-1, 1);
  }
  const shStride = (SH_REST_PER_CHANNEL[degree] ?? 0) * 3;
  const shCoeffs = shStride > 0 ? Float32Array.from({ length: count * shStride }, () => f(-1, 1)) : null;
  return { positions, colors, opacities, scales, rotations, count, shCoeffs, shDegree: degree, bounds: null };
}

/** Deep copy of a parsed-cloud shape, so the mirror under test and the reference never share memory. */
function cloneCloud(c) {
  return {
    ...c,
    positions: c.positions.slice(),
    colors: c.colors.slice(),
    opacities: c.opacities.slice(),
    scales: c.scales.slice(),
    rotations: c.rotations.slice(),
    shCoeffs: c.shCoeffs ? c.shCoeffs.slice() : null,
    bounds: c.bounds ? { center: [...c.bounds.center], radius: c.bounds.radius } : null,
  };
}

/** Largest |a - b| over equal-length typed arrays (0 for identical values, signed zeros included). */
function maxAbsDiff(a, b) {
  expect(a.length).toBe(b.length);
  let m = 0;
  for (let i = 0; i < a.length; i++) {
    if (Object.is(a[i], b[i]) || a[i] === b[i]) continue;
    m = Math.max(m, Math.abs(a[i] - b[i]));
  }
  return m;
}

/** Scale axis splatNormal picks for (sx, sy, sz); same rule, ties keep the lower axis. */
function normalAxis(sx, sy, sz) {
  let axis = 0;
  if (Math.abs(sy) < Math.abs(sx)) axis = 1;
  if (Math.abs(sz) < Math.abs(axis === 0 ? sx : sy)) axis = 2;
  return axis;
}

describe('packSplats matches the pre-rewrite implementation', () => {
  test('3000 random splats: packed output is bit-identical (max diff 0)', () => {
    const c = randomCloud(3000, makeRng(11));
    const got = packSplats(c);
    const want = referencePackSplats(c);
    expect(got.length).toBe(want.length);
    expect(maxAbsDiff(got, want)).toBe(0);
    expect(Array.from(got)).toEqual(Array.from(want));
  });

  test('normal lanes come from splatNormal for every splat, without disturbing the others', () => {
    const c = randomCloud(200, makeRng(3));
    const packed = packSplats(c);
    for (let i = 0; i < c.count; i++) {
      const o = i * SPLAT_FLOATS;
      const n = splatNormal(
        c.rotations[i * 4], c.rotations[i * 4 + 1], c.rotations[i * 4 + 2], c.rotations[i * 4 + 3],
        c.scales[i * 3], c.scales[i * 3 + 1], c.scales[i * 3 + 2],
      );
      expect(Math.fround(packed[o + SPLAT_NORMAL_SLOTS[0]])).toBe(Math.fround(n[0]));
      expect(Math.fround(packed[o + SPLAT_NORMAL_SLOTS[1]])).toBe(Math.fround(n[1]));
      expect(Math.fround(packed[o + SPLAT_NORMAL_SLOTS[2]])).toBe(Math.fround(n[2]));
    }
  });
});

describe('packShCoeffs matches the pre-rewrite implementation', () => {
  test.each([
    [3, 2],
    [3, 1],
    [2, 1],
    [1, 1],
  ])('degree %i -> %i over 500 random splats is bit-identical', (source, target) => {
    const c = randomCloud(500, makeRng(source * 10 + target), { degree: source });
    const got = packShCoeffs(c.shCoeffs, c.count, source, target);
    const want = referencePackShCoeffs(c.shCoeffs, c.count, source, target);
    expect(got).toHaveLength(want.length);
    expect(maxAbsDiff(got, want)).toBe(0);
    expect(Array.from(got)).toEqual(Array.from(want));
  });
});

describe('mirrorPackedSplatsY', () => {
  test('equals packSplats of the mirrored cloud, lane by lane', () => {
    const c = randomCloud(1000, makeRng(29));
    const packed = packSplats(c);
    mirrorPackedSplatsY(packed, c.count);

    const mirrored = mirrorYInPlace(cloneCloud(c));
    const want = packSplats(mirrored);

    // Expected packed value per lane: the mirror of splat i's packSplats output.
    // Normal: M·n is exact on the x or z scale axis. On the y axis splatNormal
    // yields -M·n, so the mirror is its negation: a sign convention only
    // (shading faces the camera), so either is the same rendered colour.
    const expected = new Float32Array(want);
    for (let i = 0; i < c.count; i++) {
      const o = i * SPLAT_FLOATS;
      const axis = normalAxis(c.scales[i * 3], c.scales[i * 3 + 1], c.scales[i * 3 + 2]);
      if (axis === 1) for (const slot of SPLAT_NORMAL_SLOTS) expected[o + slot] = -want[o + slot];
    }
    expect(packed.length).toBe(expected.length);
    expect(maxAbsDiff(packed, expected)).toBe(0);
  });

  test('is its own inverse', () => {
    const c = randomCloud(100, makeRng(5));
    const original = packSplats(c);
    const packed = packSplats(c);
    mirrorPackedSplatsY(packed, c.count);
    mirrorPackedSplatsY(packed, c.count);
    expect(maxAbsDiff(packed, original)).toBe(0);
  });

  test('negates position y and the xy / yz covariance; keeps colour and opacity', () => {
    const c = randomCloud(1, makeRng(2));
    const before = packSplats(c);
    const after = mirrorPackedSplatsY(packSplats(c), 1);
    expect(after[1]).toBe(-before[1]);
    expect(after[9]).toBe(-before[9]);
    expect(after[13]).toBe(-before[13]);
    for (const lane of [0, 2, 4, 5, 6, 7, 8, 10, 12, 14]) expect(after[lane]).toBe(before[lane]);
  });
});

describe('mirrorShCoeffsY', () => {
  test.each([
    [1, 1], [2, 2], [3, 3], [1, 2], [2, 3], [1, 3],
  ])('packed degree %i (source %i) equals packShCoeffs of the mirrored cloud', (target, source) => {
    const c = randomCloud(300, makeRng(source * 7 + target), { degree: source });
    // Mirror the packed (target-degree) copy in place, from a copy of the source.
    const packedSh = Float32Array.from(packShCoeffs(c.shCoeffs, c.count, source, target));
    mirrorShCoeffsY(packedSh, c.count, target);

    const mirrored = mirrorYInPlace(cloneCloud(c));
    const want = packShCoeffs(mirrored.shCoeffs, c.count, source, target);

    expect(packedSh).toHaveLength(want.length);
    expect(maxAbsDiff(packedSh, want)).toBe(0);
    expect(Array.from(packedSh)).toEqual(Array.from(want));
  });

  test('is a no-op at degree 0 and its own inverse', () => {
    const sh = Float32Array.from([1, 2, 3]);
    expect(mirrorShCoeffsY(sh, 1, 0)).toBe(sh);
    expect(Array.from(sh)).toEqual([1, 2, 3]);

    const c = randomCloud(50, makeRng(9), { degree: 3 });
    const packedSh = Float32Array.from(c.shCoeffs);
    mirrorShCoeffsY(packedSh, c.count, 3);
    mirrorShCoeffsY(packedSh, c.count, 3);
    expect(maxAbsDiff(packedSh, c.shCoeffs)).toBe(0);
  });
});

describe('packedSplatCenters', () => {
  test('returns the xyz centres of every splat, tightly packed', () => {
    const c = randomCloud(40, makeRng(21));
    const centers = packedSplatCenters(packSplats(c), c.count);
    expect(centers).toBeInstanceOf(Float32Array);
    expect(centers).toHaveLength(c.count * 3);
    expect(Array.from(centers)).toEqual(Array.from(c.positions));
  });
});
// ---------------------------------------------------------------------------
// Reference oracles: referencePackSplats, referencePackShCoeffs and referenceSplatNormal exactly as they
// stood before the allocation-free rewrite (HEAD), copied verbatim with
// `reference`-prefixed identifiers. The rewritten code must match them bit for bit.
// ---------------------------------------------------------------------------

/**
 * Truncates coefficient-major SH data from `sourceDegree` down to `targetDegree`.
 * Returns the input untouched when the degrees already match.
 */
function referencePackShCoeffs(shCoeffs, count, sourceDegree, targetDegree) {
    if (!shCoeffs || targetDegree <= 0) return null;
    if (targetDegree === sourceDegree) return shCoeffs;

    const srcStride = SH_REST_PER_CHANNEL[sourceDegree] * 3;
    const dstStride = SH_REST_PER_CHANNEL[targetDegree] * 3;
    const out = new Float32Array(count * dstStride);
    for (let i = 0; i < count; i++) {
        // Lower degrees are a prefix of higher ones, so a straight copy suffices.
        out.set(shCoeffs.subarray(i * srcStride, i * srcStride + dstStride), i * dstStride);
    }
    return out;
}

/** Row-major 3x3 rotation matrix from a (w,x,y,z) quaternion (assumed normalized). */
function referenceQuatToMat3(w, x, y, z) {
    return [
        1 - 2 * (y * y + z * z), 2 * (x * y - w * z),     2 * (x * z + w * y),
        2 * (x * y + w * z),     1 - 2 * (x * x + z * z), 2 * (y * z - w * x),
        2 * (x * z - w * y),     2 * (y * z + w * x),     1 - 2 * (x * x + y * y),
    ];
}

/**
 * Packs parsed splats into a single interleaved Float32Array.
 * The 3D covariance Σ = R·S·Sᵀ·Rᵀ is precomputed here (upper triangle) so the
 * vertex shader only has to project it.
 * @param {{positions:Float32Array,colors:Float32Array,opacities:Float32Array,scales:Float32Array,rotations:Float32Array,count:number}} parsed
 * @returns {Float32Array}
 */
function referencePackSplats(parsed) {
    const { positions, colors, opacities, scales, rotations, count } = parsed;
    const out = new Float32Array(count * SPLAT_FLOATS);

    for (let i = 0; i < count; i++) {
        const o = i * SPLAT_FLOATS;

        out[o + 0] = positions[i * 3 + 0];
        out[o + 1] = positions[i * 3 + 1];
        out[o + 2] = positions[i * 3 + 2];

        out[o + 4] = colors[i * 3 + 0];
        out[o + 5] = colors[i * 3 + 1];
        out[o + 6] = colors[i * 3 + 2];
        out[o + 7] = opacities[i];

        const R = referenceQuatToMat3(
            rotations[i * 4 + 0], rotations[i * 4 + 1],
            rotations[i * 4 + 2], rotations[i * 4 + 3],
        );
        const sx2 = scales[i * 3 + 0] ** 2;
        const sy2 = scales[i * 3 + 1] ** 2;
        const sz2 = scales[i * 3 + 2] ** 2;

        // Σ[i][k] = Σ_j R[i][j]·R[k][j]·s[j]²  (R row-major: R[r*3+c])
        const cov = (a, b) =>
            R[a * 3 + 0] * R[b * 3 + 0] * sx2 +
            R[a * 3 + 1] * R[b * 3 + 1] * sy2 +
            R[a * 3 + 2] * R[b * 3 + 2] * sz2;

        out[o + 8]  = cov(0, 0); // σxx
        out[o + 9]  = cov(0, 1); // σxy
        out[o + 10] = cov(0, 2); // σxz
        out[o + 12] = cov(1, 1); // σyy
        out[o + 13] = cov(1, 2); // σyz
        out[o + 14] = cov(2, 2); // σzz

        const n = referenceSplatNormal(
            rotations[i * 4 + 0], rotations[i * 4 + 1],
            rotations[i * 4 + 2], rotations[i * 4 + 3],
            scales[i * 3 + 0], scales[i * 3 + 1], scales[i * 3 + 2],
        );
        out[o + SPLAT_NORMAL_SLOTS[0]] = n[0];
        out[o + SPLAT_NORMAL_SLOTS[1]] = n[1];
        out[o + SPLAT_NORMAL_SLOTS[2]] = n[2];
    }

    return out;
}

/**
 * Unit normal of one splat: the rotation's column along the smallest scale
 * axis (ties keep the lower axis). Sign is arbitrary — shading flips it to
 * face the camera, since a disc has no inherent front.
 * @param {number} qw @param {number} qx @param {number} qy @param {number} qz
 *        rotation quaternion (w,x,y,z), as stored by the loaders
 * @param {number} sx @param {number} sy @param {number} sz  per-axis scales
 * @returns {[number, number, number]}
 */
function referenceSplatNormal(qw, qx, qy, qz, sx, sy, sz) {
    let axis = 0;
    if (Math.abs(sy) < Math.abs(sx)) axis = 1;
    if (Math.abs(sz) < Math.abs(axis === 0 ? sx : sy)) axis = 2;

    const len = Math.hypot(qw, qx, qy, qz) || 1;
    const w = qw / len, x = qx / len, y = qy / len, z = qz / len;
    // Column `axis` of the rotation matrix (same convention as referenceQuatToMat3 in
    // splat-helpers.js, so the normal is the covariance's own short axis).
    let n;
    if (axis === 0) n = [1 - 2 * (y * y + z * z), 2 * (x * y + w * z), 2 * (x * z - w * y)];
    else if (axis === 1) n = [2 * (x * y - w * z), 1 - 2 * (x * x + z * z), 2 * (y * z + w * x)];
    else n = [2 * (x * z + w * y), 2 * (y * z - w * x), 1 - 2 * (x * x + y * y)];

    const nl = Math.hypot(n[0], n[1], n[2]) || 1;
    return [n[0] / nl, n[1] / nl, n[2] / nl];
}
