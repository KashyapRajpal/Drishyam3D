import { createSequentialIndices, decodeGltfAccessor } from '../scripts/engine/gltf-accessors.js';
import { generateVertexNormals } from '../scripts/engine/gltf-geometry.js';

// Oracle copies of the pre-optimisation implementations. The fast paths must match them exactly.
const LEGACY_COMPONENTS = {
  5120: { bytes: 1, ArrayType: Int8Array, read: (view, offset) => view.getInt8(offset) },
  5121: { bytes: 1, ArrayType: Uint8Array, read: (view, offset) => view.getUint8(offset) },
  5122: { bytes: 2, ArrayType: Int16Array, read: (view, offset) => view.getInt16(offset, true) },
  5123: { bytes: 2, ArrayType: Uint16Array, read: (view, offset) => view.getUint16(offset, true) },
  5125: { bytes: 4, ArrayType: Uint32Array, read: (view, offset) => view.getUint32(offset, true) },
  5126: { bytes: 4, ArrayType: Float32Array, read: (view, offset) => view.getFloat32(offset, true) },
};
const LEGACY_COMPONENT_COUNTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };

function legacyDecode(buffer, { byteOffset, byteStride, count, componentType, type }) {
  const component = LEGACY_COMPONENTS[componentType];
  const componentCount = LEGACY_COMPONENT_COUNTS[type];
  const stride = byteStride ?? componentCount * component.bytes;
  const output = new component.ArrayType(count * componentCount);
  const view = new DataView(buffer);
  for (let element = 0; element < count; element += 1) {
    for (let index = 0; index < componentCount; index += 1) {
      output[element * componentCount + index] = component.read(view, byteOffset + element * stride + index * component.bytes);
    }
  }
  return output;
}

function seededBuffer(byteLength, seed = 0x2545f491) {
  const buffer = new ArrayBuffer(byteLength);
  const bytes = new Uint8Array(buffer);
  let state = seed;
  for (let index = 0; index < byteLength; index += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    bytes[index] = state >>> 24;
  }
  return buffer;
}

/** Runs fn and reports how many per-component DataView reads it performed. */
function countDataViewReads(fn) {
  const names = ['getInt8', 'getUint8', 'getInt16', 'getUint16', 'getUint32', 'getFloat32'];
  const spies = names.map((name) => jest.spyOn(DataView.prototype, name));
  try {
    const result = fn();
    return { result, reads: spies.reduce((total, spy) => total + spy.mock.calls.length, 0) };
  } finally {
    spies.forEach((spy) => spy.mockRestore());
  }
}

// Oracle: the pre-optimisation normal accumulation that allocated [a, b, c] per triangle.
function legacyVertexNormals(positions, indices) {
  const vertexCount = positions.length / 3;
  const normals = new Float32Array(positions.length);
  for (let triangle = 0; triangle < indices.length; triangle += 3) {
    const i0 = indices[triangle];
    const i1 = indices[triangle + 1];
    const i2 = indices[triangle + 2];
    if (i0 >= vertexCount || i1 >= vertexCount || i2 >= vertexCount) {
      throw new Error(`Triangle ${triangle / 3} contains an out-of-range index.`);
    }
    const a = i0 * 3;
    const b = i1 * 3;
    const c = i2 * 3;
    const abx = positions[b] - positions[a];
    const aby = positions[b + 1] - positions[a + 1];
    const abz = positions[b + 2] - positions[a + 2];
    const acx = positions[c] - positions[a];
    const acy = positions[c + 1] - positions[a + 1];
    const acz = positions[c + 2] - positions[a + 2];
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    for (const offset of [a, b, c]) {
      normals[offset] += nx;
      normals[offset + 1] += ny;
      normals[offset + 2] += nz;
    }
  }
  for (let vertex = 0; vertex < vertexCount; vertex += 1) {
    const offset = vertex * 3;
    const length = Math.hypot(normals[offset], normals[offset + 1], normals[offset + 2]);
    if (length > 1e-12) {
      normals[offset] /= length;
      normals[offset + 1] /= length;
      normals[offset + 2] /= length;
    } else {
      normals[offset + 1] = 1;
    }
  }
  return normals;
}

describe('glTF accessor decoding', () => {
  test('copies a misaligned, interleaved accessor into a tight float array', () => {
    const buffer = new ArrayBuffer(32);
    const view = new DataView(buffer);
    [1, 2, 3, 99, 4, 5, 6, 99].forEach((value, index) => view.setFloat32(index * 4, value, true));
    const gltf = {
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 32, byteStride: 16 }],
      accessors: [{ bufferView: 0, byteOffset: 0, componentType: 5126, count: 2, type: 'VEC3' }],
    };
    const decoded = decodeGltfAccessor(gltf, [buffer], 0);
    expect(decoded.data).toBeInstanceOf(Float32Array);
    expect([...decoded.data]).toEqual([1, 2, 3, 4, 5, 6]);
    expect(decoded.data.buffer).not.toBe(buffer);
  });

  test('normalizes signed and unsigned integer components', () => {
    const buffer = new ArrayBuffer(10);
    new Int8Array(buffer, 0, 4).set([-128, -127, 0, 127]);
    new Uint16Array(buffer, 4, 3).set([0, 32768, 65535]);
    const gltf = {
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 4 },
        { buffer: 0, byteOffset: 4, byteLength: 6 },
      ],
      accessors: [
        { bufferView: 0, componentType: 5120, normalized: true, count: 1, type: 'VEC4' },
        { bufferView: 1, componentType: 5123, normalized: true, count: 3, type: 'SCALAR' },
      ],
    };
    expect([...decodeGltfAccessor(gltf, [buffer], 0).data]).toEqual([-1, -1, 0, 1]);
    const unsigned = decodeGltfAccessor(gltf, [buffer], 1).data;
    expect(unsigned[0]).toBe(0);
    expect(unsigned[1]).toBeCloseTo(32768 / 65535);
    expect(unsigned[2]).toBe(1);
  });

  test('copies values from a deliberately misaligned accessor offset', () => {
    const buffer = new ArrayBuffer(10);
    const view = new DataView(buffer);
    view.setUint16(1, 12, true);
    view.setUint16(3, 34, true);
    const gltf = {
      bufferViews: [{ buffer: 0, byteOffset: 1, byteLength: 4 }],
      accessors: [{ bufferView: 0, componentType: 5123, count: 2, type: 'SCALAR' }],
    };
    expect([...decodeGltfAccessor(gltf, [buffer], 0).data]).toEqual([12, 34]);
  });

  test('rejects sparse and out-of-range accessors with specific errors', () => {
    const buffer = new ArrayBuffer(4);
    const gltf = {
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 4 }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 1, type: 'SCALAR', sparse: {} }],
    };
    expect(() => decodeGltfAccessor(gltf, [buffer], 0)).toThrow(/sparse accessor/);
    delete gltf.accessors[0].sparse;
    gltf.accessors[0].count = 2;
    expect(() => decodeGltfAccessor(gltf, [buffer], 0)).toThrow(/beyond its bufferView/);
  });
});

describe('glTF generated geometry fallbacks', () => {
  test('chooses a sufficient sequential index type', () => {
    expect(createSequentialIndices(3)).toEqual(new Uint16Array([0, 1, 2]));
    const large = createSequentialIndices(65537);
    expect(large).toBeInstanceOf(Uint32Array);
    expect(large[65536]).toBe(65536);
  });

  test('generates normalized area-weighted vertex normals', () => {
    const normals = generateVertexNormals(
      new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
      new Uint16Array([0, 1, 2]),
    );
    expect([...normals]).toEqual([0, 0, 1, 0, 0, 1, 0, 0, 1]);
  });
});

describe('glTF accessor bulk fast path', () => {
  const COMPONENT_TYPES = [5120, 5121, 5122, 5123, 5125, 5126];
  const ELEMENT_TYPES = ['SCALAR', 'VEC2', 'VEC3', 'VEC4', 'MAT2', 'MAT3', 'MAT4'];

  test.each(COMPONENT_TYPES.flatMap((componentType) => ELEMENT_TYPES.map((type) => [componentType, type])))(
    'tight aligned component %i %s matches the per-component decoder without DataView reads',
    (componentType, type) => {
      const buffer = seededBuffer(4096);
      const gltf = {
        bufferViews: [{ buffer: 0, byteOffset: 8, byteLength: 4096 - 8 }],
        accessors: [{ bufferView: 0, byteOffset: 8, componentType, count: 7, type }],
      };
      const { result: decoded, reads } = countDataViewReads(() => decodeGltfAccessor(gltf, [buffer], 0));
      expect(reads).toBe(0);
      const expected = legacyDecode(buffer, { byteOffset: 16, count: 7, componentType, type });
      expect(decoded.data).toBeInstanceOf(expected.constructor);
      expect(decoded.data.length).toBe(expected.length);
      expect(decoded.data).toEqual(expected);
      expect(decoded.data.buffer).not.toBe(buffer);
    },
  );

  test('explicit bufferView byteStride equal to the element size still takes the bulk path', () => {
    const buffer = seededBuffer(256);
    const gltf = {
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 256, byteStride: 12 }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 5, type: 'VEC3' }],
    };
    const { result: decoded, reads } = countDataViewReads(() => decodeGltfAccessor(gltf, [buffer], 0));
    expect(reads).toBe(0);
    expect(decoded.data).toEqual(legacyDecode(buffer, { byteOffset: 0, byteStride: 12, count: 5, componentType: 5126, type: 'VEC3' }));
  });

  test('unaligned accessor offsets use the per-component path and still match the oracle', () => {
    const buffer = seededBuffer(512);
    for (const componentType of [5122, 5123, 5125, 5126]) {
      const gltf = {
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 512 }],
        accessors: [{ bufferView: 0, byteOffset: 1, componentType, count: 4, type: 'VEC2' }],
      };
      const { result: decoded, reads } = countDataViewReads(() => decodeGltfAccessor(gltf, [buffer], 0));
      expect(reads).toBeGreaterThan(0);
      expect(decoded.data).toEqual(legacyDecode(buffer, { byteOffset: 1, count: 4, componentType, type: 'VEC2' }));
    }
  });

  test('strided accessors use the per-component path and still match the oracle', () => {
    const buffer = seededBuffer(512);
    const gltf = {
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 512, byteStride: 16 }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 6, type: 'VEC3' }],
    };
    const { result: decoded, reads } = countDataViewReads(() => decodeGltfAccessor(gltf, [buffer], 0));
    expect(reads).toBeGreaterThan(0);
    expect(decoded.data).toEqual(legacyDecode(buffer, { byteOffset: 0, byteStride: 16, count: 6, componentType: 5126, type: 'VEC3' }));
  });

  test('normalized integers take the per-component path', () => {
    const buffer = seededBuffer(64);
    const gltf = {
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 64 }],
      accessors: [{ bufferView: 0, componentType: 5121, normalized: true, count: 8, type: 'VEC4' }],
    };
    const { result: decoded, reads } = countDataViewReads(() => decodeGltfAccessor(gltf, [buffer], 0));
    expect(reads).toBeGreaterThan(0);
    expect(decoded.data).toBeInstanceOf(Float32Array);
    expect(decoded.normalized).toBe(true);
  });

  test('a bulk-copied accessor is detached from the source buffer', () => {
    const buffer = seededBuffer(48);
    const gltf = {
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 48 }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 4, type: 'VEC3' }],
    };
    const decoded = decodeGltfAccessor(gltf, [buffer], 0);
    const before = [...decoded.data];
    new Uint8Array(buffer).fill(0xff);
    expect([...decoded.data]).toEqual(before);
  });
});

describe('glTF generated normals against the pre-optimisation oracle', () => {
  test('matches exactly on a random mesh with degenerate triangles', () => {
    const vertexCount = 2000;
    const triangleCount = 4000;
    const positions = new Float32Array(vertexCount * 3);
    let state = 12345;
    const random = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
    for (let index = 0; index < positions.length; index += 1) positions[index] = random() * 20 - 10;
    const indices = new Uint32Array(triangleCount * 3);
    for (let triangle = 0; triangle < triangleCount; triangle += 1) {
      const base = triangle * 3;
      indices[base] = Math.floor(random() * vertexCount);
      indices[base + 1] = triangle % 97 === 0 ? indices[base] : Math.floor(random() * vertexCount);
      indices[base + 2] = Math.floor(random() * vertexCount);
    }
    expect(generateVertexNormals(positions, indices)).toEqual(legacyVertexNormals(positions, indices));
  });
});
