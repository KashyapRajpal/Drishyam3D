import {
  parsePly, mirrorYInPlace, sigmoid, SH_C0, SH_REST_FLIP_Y, SH_REST_PER_CHANNEL,
  shDegreeFromRestCount, shMirrorYSigns,
} from '../scripts/engine/ply-loader.js';

// Standard 3DGS vertex properties used by the synthetic fixture (all float32).
const BASE_PROPS = [
  'x', 'y', 'z',
  'f_dc_0', 'f_dc_1', 'f_dc_2',
  'opacity',
  'scale_0', 'scale_1', 'scale_2',
  'rot_0', 'rot_1', 'rot_2', 'rot_3',
];

/** `restCount` f_rest_* property names, or none. */
function propsWithRest(restCount) {
  return BASE_PROPS.concat(
    Array.from({ length: restCount }, (_, i) => `f_rest_${i}`),
  );
}

const PROPS = BASE_PROPS;

/**
 * Builds a binary_little_endian PLY ArrayBuffer from an array of vertex objects
 * (keyed by the property names above).
 */
function buildPly(vertices, { format = 'binary_little_endian', props = BASE_PROPS } = {}) {
  const header =
    'ply\n' +
    `format ${format} 1.0\n` +
    `element vertex ${vertices.length}\n` +
    props.map((p) => `property float ${p}`).join('\n') + '\n' +
    'end_header\n';

  const headerBytes = new TextEncoder().encode(header);
  const stride = props.length * 4;
  const body = new ArrayBuffer(vertices.length * stride);
  const dv = new DataView(body);
  vertices.forEach((v, i) => {
    props.forEach((p, j) => {
      dv.setFloat32(i * stride + j * 4, v[p] ?? 0, true);
    });
  });

  const out = new Uint8Array(headerBytes.length + body.byteLength);
  out.set(headerBytes, 0);
  out.set(new Uint8Array(body), headerBytes.length);
  return out.buffer;
}

describe('parsePly', () => {
  const v0 = {
    x: 1, y: 2, z: 3,
    f_dc_0: 1.0, f_dc_1: 0.0, f_dc_2: -1.0,
    opacity: 0.0,            // sigmoid(0) = 0.5
    scale_0: 0, scale_1: 1, scale_2: -1, // exp -> 1, e, 1/e
    rot_0: 1, rot_1: 1, rot_2: 0, rot_3: 0, // normalize -> (√½, √½, 0, 0)
  };
  const v1 = {
    x: -1, y: -2, z: -3,
    f_dc_0: 0, f_dc_1: 0, f_dc_2: 0,
    opacity: 2.0,
    scale_0: 0, scale_1: 0, scale_2: 0,
    rot_0: 0, rot_1: 0, rot_2: 0, rot_3: 2, // normalize -> (0,0,0,1)
  };

  test('parses count, positions, and bounds verbatim (no reorientation)', () => {
    const result = parsePly(buildPly([v0, v1]));
    expect(result.count).toBe(2);
    // The parser preserves the file's coordinate frame exactly.
    expect(Array.from(result.positions)).toEqual([1, 2, 3, -1, -2, -3]);

    // center = midpoint = origin; radius = distance from origin to either point.
    expect(result.bounds.center).toEqual([0, 0, 0]);
    expect(result.bounds.radius).toBeCloseTo(Math.hypot(1, 2, 3), 5);
  });

  test('applies SH degree-0 color, sigmoid opacity, exp scale', () => {
    const { colors, opacities, scales } = parsePly(buildPly([v0, v1]));

    expect(colors[0]).toBeCloseTo(0.5 + SH_C0 * 1.0, 6);
    expect(colors[1]).toBeCloseTo(0.5, 6);
    expect(colors[2]).toBeCloseTo(0.5 + SH_C0 * -1.0, 6);

    expect(opacities[0]).toBeCloseTo(0.5, 6);
    expect(opacities[1]).toBeCloseTo(sigmoid(2.0), 6);

    expect(scales[0]).toBeCloseTo(1, 6);
    expect(scales[1]).toBeCloseTo(Math.E, 5);
    expect(scales[2]).toBeCloseTo(1 / Math.E, 6);
  });

  test('normalizes rotation quaternions', () => {
    const { rotations } = parsePly(buildPly([v0, v1]));
    const inv = 1 / Math.SQRT2;
    expect(rotations[0]).toBeCloseTo(inv, 6);
    expect(rotations[1]).toBeCloseTo(inv, 6);
    expect(rotations[2]).toBeCloseTo(0, 6);
    expect(rotations[3]).toBeCloseTo(0, 6);
    // v1: (0,0,0,2) -> (0,0,0,1)
    expect(rotations[4]).toBeCloseTo(0, 6);
    expect(rotations[7]).toBeCloseTo(1, 6);
  });

  test('handles an empty point cloud', () => {
    const result = parsePly(buildPly([]));
    expect(result.count).toBe(0);
    expect(result.bounds).toBeNull();
    expect(result.positions.length).toBe(0);
  });

  test('rejects ASCII PLY', () => {
    expect(() => parsePly(buildPly([v0], { format: 'ascii' }))).toThrow(/ASCII/);
  });

  test('rejects a buffer without end_header', () => {
    const bytes = new TextEncoder().encode('ply\nformat binary_little_endian 1.0\n');
    expect(() => parsePly(bytes.buffer)).toThrow(/end_header/);
  });

  test('rejects a truncated binary body', () => {
    const full = new Uint8Array(buildPly([v0, v1]));
    // Drop the last few bytes so the body is shorter than declared.
    expect(() => parsePly(full.slice(0, full.length - 8).buffer)).toThrow(/shorter/);
  });

  test('reports degree 0 and no SH data when f_rest_* is absent', () => {
    const result = parsePly(buildPly([v0, v1]));
    expect(result.shDegree).toBe(0);
    expect(result.shCoeffs).toBeNull();
  });
});

describe('shDegreeFromRestCount', () => {
  test('maps per-channel coefficient counts to the highest fully-covered degree', () => {
    expect(shDegreeFromRestCount(0)).toBe(0);
    expect(shDegreeFromRestCount(2)).toBe(0);  // partial degree 1 is unusable
    expect(shDegreeFromRestCount(3)).toBe(1);
    expect(shDegreeFromRestCount(7)).toBe(1);  // partial degree 2
    expect(shDegreeFromRestCount(8)).toBe(2);
    expect(shDegreeFromRestCount(14)).toBe(2); // partial degree 3
    expect(shDegreeFromRestCount(15)).toBe(3);
  });
});

describe('parsePly spherical harmonics', () => {
  /**
   * Builds one vertex whose f_rest_* values encode their own PLY index, so a
   * mis-ordered read is immediately visible in the assertion.
   */
  function vertexWithRest(restCount) {
    const v = { x: 0, y: 0, z: 0, rot_0: 1 };
    for (let i = 0; i < restCount; i++) v[`f_rest_${i}`] = i + 1;
    return v;
  }

  test('detects degree 3 from 45 f_rest properties', () => {
    const props = propsWithRest(45);
    const { shDegree, shCoeffs } = parsePly(buildPly([vertexWithRest(45)], { props }));
    expect(shDegree).toBe(3);
    expect(shCoeffs).toHaveLength(15 * 3);
  });

  test('re-interleaves channel-major file data into coefficient-major rgb triples', () => {
    // Degree 1: 9 rest props, channel-major => R=[1,2,3], G=[4,5,6], B=[7,8,9].
    const props = propsWithRest(9);
    const { shDegree, shCoeffs } = parsePly(buildPly([vertexWithRest(9)], { props }));
    expect(shDegree).toBe(1);

    // The parser passes SH coefficients through verbatim (mirrorYInPlace handles signs).
    expect(Array.from(shCoeffs)).toEqual([
      1, 4, 7, // coeff 0 = (R0,G0,B0)
      2, 5, 8, // coeff 1 = (R1,G1,B1)
      3, 6, 9, // coeff 2 = (R2,G2,B2)
    ]);
  });

  test('keeps only the highest fully-covered degree when extra coefficients exist', () => {
    // 30 rest props => 10 per channel => degree 2 (8 per channel) is the most we can use.
    const props = propsWithRest(30);
    const { shDegree, shCoeffs } = parsePly(buildPly([vertexWithRest(30)], { props }));
    expect(shDegree).toBe(2);
    expect(shCoeffs).toHaveLength(8 * 3);
    // Green channel of coefficient 0 is f_rest_10 (= 11), passed through verbatim.
    expect(shCoeffs[1]).toBeCloseTo(11, 6);
  });

  test('keeps per-splat SH blocks independent', () => {
    const props = propsWithRest(9);
    const a = vertexWithRest(9);
    const b = { x: 0, y: 0, z: 0, rot_0: 1 };
    for (let i = 0; i < 9; i++) b[`f_rest_${i}`] = (i + 1) * 10;

    const { shCoeffs } = parsePly(buildPly([a, b], { props }));
    expect(shCoeffs).toHaveLength(2 * 9);
    expect(shCoeffs[0]).toBeCloseTo(1, 6);   // splat 0, coeff 0, red
    expect(shCoeffs[9]).toBeCloseTo(10, 6);  // splat 1, coeff 0, red
  });
});

describe('mirrorYInPlace', () => {
  function vertexWithRest(restCount, extra = {}) {
    const v = { x: 0, y: 0, z: 0, rot_0: 1, ...extra };
    for (let i = 0; i < restCount; i++) v[`f_rest_${i}`] = i + 1;
    return v;
  }

  test('reflects positions and bounds about the XZ plane (y -> -y)', () => {
    const parsed = parsePly(buildPly([
      { x: 1, y: 2, z: 3, rot_0: 1 },
      { x: -1, y: -4, z: -3, rot_0: 1 },
    ]));
    mirrorYInPlace(parsed);
    expect(Array.from(parsed.positions)).toEqual([1, -2, 3, -1, 4, -3]);
    // center y flips; radius is unchanged.
    expect(parsed.bounds.center[1]).toBeCloseTo(-((2 + -4) / 2), 6);
  });

  test('mirrors gaussian rotations by negating qx and qz', () => {
    // rot (1,1,1,1) normalizes to (0.5, 0.5, 0.5, 0.5).
    const parsed = parsePly(buildPly([
      { x: 0, y: 0, z: 0, rot_0: 1, rot_1: 1, rot_2: 1, rot_3: 1 },
    ]));
    mirrorYInPlace(parsed);
    // (w,x,y,z) -> (w,-x,y,-z)
    expect(parsed.rotations[0]).toBeCloseTo(0.5, 6);   // w unchanged
    expect(parsed.rotations[1]).toBeCloseTo(-0.5, 6);  // x negated
    expect(parsed.rotations[2]).toBeCloseTo(0.5, 6);   // y unchanged
    expect(parsed.rotations[3]).toBeCloseTo(-0.5, 6);  // z negated
  });

  test('negates exactly the SH basis functions that are odd in y', () => {
    const props = propsWithRest(45);
    const parsed = parsePly(buildPly([vertexWithRest(45)], { props }));
    mirrorYInPlace(parsed);

    for (let k = 0; k < 15; k++) {
      // Red channel of coefficient k is f_rest_k, whose stored value is k+1.
      const expected = SH_REST_FLIP_Y.has(k) ? -(k + 1) : (k + 1);
      expect(parsed.shCoeffs[k * 3]).toBeCloseTo(expected, 6);
    }
    // Guard the exact flip set, since a wrong one silently mis-shades the scene.
    expect([...SH_REST_FLIP_Y].sort((a, b) => a - b)).toEqual([0, 3, 4, 8, 9, 10]);
  });

  test('is its own inverse', () => {
    const props = propsWithRest(9);
    const original = parsePly(buildPly([vertexWithRest(9, { x: 1, y: 2, z: 3, rot_1: 1, rot_3: 1 })], { props }));
    const roundTrip = parsePly(buildPly([vertexWithRest(9, { x: 1, y: 2, z: 3, rot_1: 1, rot_3: 1 })], { props }));
    mirrorYInPlace(roundTrip);
    mirrorYInPlace(roundTrip);
    expect(Array.from(roundTrip.positions)).toEqual(Array.from(original.positions));
    expect(Array.from(roundTrip.rotations)).toEqual(Array.from(original.rotations));
    expect(Array.from(roundTrip.shCoeffs)).toEqual(Array.from(original.shCoeffs));
  });
});

// ---------------------------------------------------------------------------
// Reference oracle: parsePly exactly as it stood before the read-plan rewrite
// (HEAD), copied verbatim with `reference`-prefixed identifiers. The rewritten
// parser must reproduce its output bit for bit on every layout.
// ---------------------------------------------------------------------------

// PLY property type -> { size in bytes, DataView getter name }.
const REFERENCE_PLY_TYPES = {
    char:   { size: 1, get: 'getInt8' },
    uchar:  { size: 1, get: 'getUint8' },
    int8:   { size: 1, get: 'getInt8' },
    uint8:  { size: 1, get: 'getUint8' },
    short:  { size: 2, get: 'getInt16' },
    ushort: { size: 2, get: 'getUint16' },
    int16:  { size: 2, get: 'getInt16' },
    uint16: { size: 2, get: 'getUint16' },
    int:    { size: 4, get: 'getInt32' },
    uint:   { size: 4, get: 'getUint32' },
    int32:  { size: 4, get: 'getInt32' },
    uint32: { size: 4, get: 'getUint32' },
    float:  { size: 4, get: 'getFloat32' },
    float32:{ size: 4, get: 'getFloat32' },
    double: { size: 8, get: 'getFloat64' },
    float64:{ size: 8, get: 'getFloat64' },
};

const REFERENCE_HEADER_TERMINATOR = 'end_header\n';

/**
 * Parses the ASCII header of a `.ply` buffer.
 * @param {Uint8Array} bytes
 * @returns {{ vertexCount: number, properties: Array<{name:string,type:object}>, stride: number, dataOffset: number, littleEndian: boolean }}
 */
function referenceParseHeader(bytes) {
    // Locate the end of the header without decoding the whole (possibly huge) buffer.
    const headerLimit = Math.min(bytes.length, 64 * 1024);
    const headerText = new TextDecoder('ascii').decode(bytes.subarray(0, headerLimit));
    const terminatorIdx = headerText.indexOf(REFERENCE_HEADER_TERMINATOR);
    if (terminatorIdx === -1) {
        throw new Error('Invalid PLY: missing "end_header".');
    }
    const dataOffset = terminatorIdx + REFERENCE_HEADER_TERMINATOR.length;

    const lines = headerText.slice(0, terminatorIdx).split('\n').map((l) => l.replace(/\r$/, '').trim());
    if (lines[0] !== 'ply') {
        throw new Error('Invalid PLY: missing "ply" magic.');
    }

    let littleEndian = true;
    let vertexCount = 0;
    let inVertexElement = false;
    const properties = [];

    for (const line of lines) {
        if (line.startsWith('format ')) {
            const fmt = line.split(/\s+/)[1];
            if (fmt === 'ascii') {
                throw new Error('ASCII PLY is not supported; expected binary_little_endian.');
            }
            littleEndian = fmt !== 'binary_big_endian';
        } else if (line.startsWith('element ')) {
            const [, name, count] = line.split(/\s+/);
            inVertexElement = name === 'vertex';
            if (inVertexElement) vertexCount = parseInt(count, 10);
        } else if (line.startsWith('property ') && inVertexElement) {
            const parts = line.split(/\s+/);
            // "property <type> <name>" — list properties are unsupported for vertex data.
            if (parts[1] === 'list') {
                throw new Error('Unsupported PLY list property in vertex element.');
            }
            const type = REFERENCE_PLY_TYPES[parts[1]];
            if (!type) throw new Error(`Unsupported PLY property type: ${parts[1]}`);
            properties.push({ name: parts[2], type });
        }
    }

    const stride = properties.reduce((sum, p) => sum + p.type.size, 0);
    return { vertexCount, properties, stride, dataOffset, littleEndian };
}
function referenceParsePly(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    const { vertexCount, properties, stride, dataOffset, littleEndian } = referenceParseHeader(bytes);

    if (dataOffset + vertexCount * stride > bytes.length) {
        throw new Error('Invalid PLY: binary body shorter than header declares.');
    }

    // Per-property byte offset within a vertex record.
    const offsets = {};
    let running = 0;
    for (const p of properties) {
        offsets[p.name] = { off: running, get: p.type.get };
        running += p.type.size;
    }

    const view = new DataView(arrayBuffer, dataOffset);
    const has = (name) => name in offsets;
    const read = (base, name) => {
        const p = offsets[name];
        return view[p.get](base + p.off, littleEndian);
    };

    const positions = new Float32Array(vertexCount * 3);
    const colors = new Float32Array(vertexCount * 3);
    const opacities = new Float32Array(vertexCount);
    const scales = new Float32Array(vertexCount * 3);
    const rotations = new Float32Array(vertexCount * 4);

    // --- Non-DC spherical harmonics ---------------------------------------
    // Count the contiguous f_rest_* run, then keep only the coefficients of the
    // highest degree the file fully covers (a partial degree is unusable).
    let restCount = 0;
    while (has(`f_rest_${restCount}`)) restCount++;
    const restPerChannel = Math.floor(restCount / 3);
    const shDegree = shDegreeFromRestCount(restPerChannel);
    const shPerChannel = SH_REST_PER_CHANNEL[shDegree];

    // Resolve the DataView accessors once, in output order (coefficient-major
    // rgb triples), instead of rebuilding `f_rest_N` strings per vertex.
    const shReaders = [];
    for (let k = 0; k < shPerChannel; k++) {
        for (let c = 0; c < 3; c++) {
            shReaders.push(offsets[`f_rest_${c * restPerChannel + k}`]);
        }
    }
    const shStride = shPerChannel * 3;
    const shCoeffs = shPerChannel > 0 ? new Float32Array(vertexCount * shStride) : null;

    let cx = 0, cy = 0, cz = 0;

    for (let i = 0; i < vertexCount; i++) {
        const base = i * stride;

        const x = has('x') ? read(base, 'x') : 0;
        const y = has('y') ? read(base, 'y') : 0;
        const z = has('z') ? read(base, 'z') : 0;
        // Preserve the file's coordinate frame verbatim (see mirrorYInPlace for the flip).
        positions[i * 3 + 0] = x;
        positions[i * 3 + 1] = y;
        positions[i * 3 + 2] = z;
        cx += x; cy += y; cz += z;

        // Color from SH degree-0 DC term (default mid-grey if absent).
        colors[i * 3 + 0] = has('f_dc_0') ? 0.5 + SH_C0 * read(base, 'f_dc_0') : 0.5;
        colors[i * 3 + 1] = has('f_dc_1') ? 0.5 + SH_C0 * read(base, 'f_dc_1') : 0.5;
        colors[i * 3 + 2] = has('f_dc_2') ? 0.5 + SH_C0 * read(base, 'f_dc_2') : 0.5;

        opacities[i] = has('opacity') ? sigmoid(read(base, 'opacity')) : 1;

        scales[i * 3 + 0] = has('scale_0') ? Math.exp(read(base, 'scale_0')) : 1;
        scales[i * 3 + 1] = has('scale_1') ? Math.exp(read(base, 'scale_1')) : 1;
        scales[i * 3 + 2] = has('scale_2') ? Math.exp(read(base, 'scale_2')) : 1;

        // Rotation quaternion stored as (rot_0..3); normalize and canonicalize (qw > 0).
        let qw = has('rot_0') ? read(base, 'rot_0') : 1;
        let qx = has('rot_1') ? read(base, 'rot_1') : 0;
        let qy = has('rot_2') ? read(base, 'rot_2') : 0;
        let qz = has('rot_3') ? read(base, 'rot_3') : 0;
        const len = Math.hypot(qw, qx, qy, qz) || 1;
        qw /= len;
        qx /= len;
        qy /= len;
        qz /= len;
        // Ensure qw >= 0 (canonical form; q and -q are equivalent, but we pick the shorter arc).
        if (qw < 0) {
            qw = -qw;
            qx = -qx;
            qy = -qy;
            qz = -qz;
        }
        rotations[i * 4 + 0] = qw;
        rotations[i * 4 + 1] = qx;
        rotations[i * 4 + 2] = qy;
        rotations[i * 4 + 3] = qz;

        // SH rest terms, verbatim (mirrorYInPlace sign-corrects them if flipped).
        if (shCoeffs) {
            const shBase = i * shStride;
            for (let n = 0; n < shStride; n++) {
                const p = shReaders[n];
                shCoeffs[shBase + n] = view[p.get](base + p.off, littleEndian);
            }
        }
    }

    let bounds = null;
    if (vertexCount > 0) {
        const center = [cx / vertexCount, cy / vertexCount, cz / vertexCount];
        let radius = 0;
        for (let i = 0; i < vertexCount; i++) {
            const dx = positions[i * 3] - center[0];
            const dy = positions[i * 3 + 1] - center[1];
            const dz = positions[i * 3 + 2] - center[2];
            const d = Math.hypot(dx, dy, dz);
            if (d > radius) radius = d;
        }
        bounds = { center, radius };
    }

    return {
        positions, colors, opacities, scales, rotations,
        count: vertexCount, shCoeffs, shDegree, bounds,
    };
}

/**
 * Largest |a - b| over two typed arrays of equal length. Identical values
 * (including Infinity and NaN) count as zero difference; Infinity - Infinity is
 * NaN and would otherwise poison the maximum.
 */
function maxAbsDiff(a, b) {
  expect(a.length).toBe(b.length);
  let m = 0;
  for (let i = 0; i < a.length; i++) {
    if (Object.is(a[i], b[i])) continue;
    m = Math.max(m, Math.abs(a[i] - b[i]));
  }
  return m;
}

/** Asserts a parse result is identical to the reference parse (max diff 0, same signed zeros). */
function expectSameAsReference(buffer) {
  const got = parsePly(buffer);
  const want = referenceParsePly(buffer);
  for (const key of ['positions', 'colors', 'opacities', 'scales', 'rotations']) {
    expect(maxAbsDiff(got[key], want[key])).toBe(0);
    expect(Array.from(got[key])).toEqual(Array.from(want[key]));
  }
  if (want.shCoeffs === null) {
    expect(got.shCoeffs).toBeNull();
  } else {
    expect(maxAbsDiff(got.shCoeffs, want.shCoeffs)).toBe(0);
    expect(Array.from(got.shCoeffs)).toEqual(Array.from(want.shCoeffs));
  }
  expect(got.count).toBe(want.count);
  expect(got.shDegree).toBe(want.shDegree);
  expect(got.bounds).toEqual(want.bounds);
  return got;
}

/** Deterministic pseudo-random numbers in [-1, 1) (LCG, so fixtures are reproducible). */
function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296 * 2 - 1;
  };
}

/** Builds a PLY with explicitly typed vertex properties, in either endianness. */
function buildTypedPly(vertices, props, { littleEndian = true } = {}) {
  const sizes = { char: 1, uchar: 1, short: 2, ushort: 2, int: 4, uint: 4, float: 4, double: 8 };
  const header =
    'ply\n' +
    `format ${littleEndian ? 'binary_little_endian' : 'binary_big_endian'} 1.0\n` +
    `element vertex ${vertices.length}\n` +
    props.map((p) => `property ${p.type} ${p.name}`).join('\n') + '\n' +
    'end_header\n';
  const headerBytes = new TextEncoder().encode(header);
  const stride = props.reduce((sum, p) => sum + sizes[p.type], 0);
  const body = new ArrayBuffer(vertices.length * stride);
  const dv = new DataView(body);
  vertices.forEach((v, i) => {
    let off = i * stride;
    for (const p of props) {
      const val = v[p.name] ?? 0;
      switch (p.type) {
        case 'char': dv.setInt8(off, val); break;
        case 'uchar': dv.setUint8(off, val); break;
        case 'short': dv.setInt16(off, val, littleEndian); break;
        case 'ushort': dv.setUint16(off, val, littleEndian); break;
        case 'int': dv.setInt32(off, val, littleEndian); break;
        case 'uint': dv.setUint32(off, val, littleEndian); break;
        case 'float': dv.setFloat32(off, val, littleEndian); break;
        case 'double': dv.setFloat64(off, val, littleEndian); break;
        default: throw new Error(`unknown type ${p.type}`);
      }
      off += sizes[p.type];
    }
  });
  const out = new Uint8Array(headerBytes.length + body.byteLength);
  out.set(headerBytes, 0);
  out.set(new Uint8Array(body), headerBytes.length);
  return out.buffer;
}

describe('parsePly read plan matches the reference parser exactly', () => {
  const rand = lcg(7);
  const f32Props = (restCount) => [
    'x', 'y', 'z', 'nx', 'ny', 'nz', 'f_dc_0', 'f_dc_1', 'f_dc_2',
    ...Array.from({ length: restCount }, (_, i) => `f_rest_${i}`),
    'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3',
  ].map((name) => ({ name, type: 'float' }));

  /** Random vertices for the given typed property list (integers stay in range). */
  function randomVertices(props, n) {
    return Array.from({ length: n }, () => {
      const v = {};
      for (const p of props) {
        const r = rand();
        if (p.type === 'float' || p.type === 'double') v[p.name] = r * 3;
        else if (p.type === 'char' || p.type === 'short' || p.type === 'int') v[p.name] = Math.round(r * 100);
        else v[p.name] = Math.round((r + 1) * 100); // unsigned
      }
      return v;
    });
  }

  test('standard 3DGS layout, all float32 little-endian, degree 3', () => {
    const props = f32Props(45);
    expectSameAsReference(buildTypedPly(randomVertices(props, 200), props));
  });

  test('all float32 little-endian, degree 2 (partial trailing coefficients ignored)', () => {
    const props = f32Props(30);
    const got = expectSameAsReference(buildTypedPly(randomVertices(props, 50), props));
    expect(got.shDegree).toBe(2);
  });

  test('mixed property types, little-endian (generic getter path)', () => {
    const props = [
      { name: 'x', type: 'double' }, { name: 'y', type: 'float' }, { name: 'z', type: 'int' },
      { name: 'f_dc_0', type: 'uchar' }, { name: 'f_dc_1', type: 'ushort' }, { name: 'f_dc_2', type: 'short' },
      { name: 'opacity', type: 'char' },
      { name: 'scale_0', type: 'float' }, { name: 'scale_1', type: 'double' }, { name: 'scale_2', type: 'uint' },
      { name: 'rot_0', type: 'short' }, { name: 'rot_1', type: 'float' }, { name: 'rot_2', type: 'double' }, { name: 'rot_3', type: 'uchar' },
      ...['char', 'uchar', 'short', 'ushort', 'int', 'uint', 'float', 'double', 'float']
        .map((type, i) => ({ name: `f_rest_${i}`, type })),
    ];
    const verts = randomVertices(props, 120);
    expectSameAsReference(buildTypedPly(verts, props));
  });

  test('big-endian float32 (generic path, big-endian getters)', () => {
    const props = f32Props(9);
    expectSameAsReference(buildTypedPly(randomVertices(props, 40), props, { littleEndian: false }));
  });

  test('big-endian mixed types', () => {
    const props = [
      { name: 'x', type: 'double' }, { name: 'y', type: 'short' }, { name: 'z', type: 'float' },
      { name: 'opacity', type: 'ushort' }, { name: 'rot_0', type: 'float' },
      ...Array.from({ length: 3 }, (_, i) => ({ name: `f_rest_${i}`, type: 'int' })),
    ];
    expectSameAsReference(buildTypedPly(randomVertices(props, 30), props, { littleEndian: false }));
  });

  test('absent properties fall back to the same defaults', () => {
    const props = [{ name: 'x', type: 'float' }, { name: 'scale_2', type: 'float' }];
    const got = expectSameAsReference(buildTypedPly(randomVertices(props, 10), props));
    expect(got.opacities[0]).toBe(1);
    expect(got.colors[0]).toBe(0.5);
  });
});

describe('shMirrorYSigns', () => {
  test('gives the y-parity sign of each non-DC coefficient, per degree', () => {
    expect(shMirrorYSigns(0)).toEqual([]);
    expect(shMirrorYSigns(1)).toEqual([-1, 1, 1]);
    expect(shMirrorYSigns(2)).toEqual([-1, 1, 1, -1, -1, 1, 1, 1]);
    expect(shMirrorYSigns(3)).toEqual([-1, 1, 1, -1, -1, 1, 1, 1, -1, -1, -1, 1, 1, 1, 1]);
  });

  test('is -1 exactly on SH_REST_FLIP_Y, within each degree', () => {
    for (const degree of [1, 2, 3]) {
      const signs = shMirrorYSigns(degree);
      expect(signs).toHaveLength(SH_REST_PER_CHANNEL[degree]);
      signs.forEach((s, k) => expect(s).toBe(SH_REST_FLIP_Y.has(k) ? -1 : 1));
    }
  });
});
