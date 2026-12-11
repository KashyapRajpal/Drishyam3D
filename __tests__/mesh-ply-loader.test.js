import { parseMeshPly, meshTransferables } from '../scripts/engine/mesh-ply-loader.js';

// DataView setters keyed by PLY type name, with byte sizes.
const WRITERS = {
  uchar:  { size: 1, set: 'setUint8' },
  ushort: { size: 2, set: 'setUint16' },
  short:  { size: 2, set: 'setInt16' },
  int:    { size: 4, set: 'setInt32' },
  uint:   { size: 4, set: 'setUint32' },
  float:  { size: 4, set: 'setFloat32' },
  double: { size: 8, set: 'setFloat64' },
};

/**
 * Encodes a binary mesh PLY from ordered element specs:
 *   { name, props: [{ name, type } | { name, list: [countType, itemType] }], records: [{...}] }
 */
function encodeMeshPly(elements, { bigEndian = false } = {}) {
  const format = bigEndian ? 'binary_big_endian' : 'binary_little_endian';
  const headerLines = ['ply', `format ${format} 1.0`];
  for (const el of elements) {
    headerLines.push(`element ${el.name} ${el.records.length}`);
    for (const p of el.props) {
      headerLines.push(p.list ? `property list ${p.list[0]} ${p.list[1]} ${p.name}` : `property ${p.type} ${p.name}`);
    }
  }
  headerLines.push('end_header', '');
  const headerBytes = new TextEncoder().encode(headerLines.join('\n'));

  // Two passes: size, then write.
  let size = 0;
  const measure = (type) => { size += WRITERS[type].size; };
  for (const el of elements) {
    for (const rec of el.records) {
      for (const p of el.props) {
        if (p.list) { measure(p.list[0]); rec[p.name].forEach(() => measure(p.list[1])); }
        else measure(p.type);
      }
    }
  }

  const body = new ArrayBuffer(size);
  const dv = new DataView(body);
  let off = 0;
  const write = (type, value) => { const w = WRITERS[type]; dv[w.set](off, value, !bigEndian); off += w.size; };
  for (const el of elements) {
    for (const rec of el.records) {
      for (const p of el.props) {
        if (p.list) { write(p.list[0], rec[p.name].length); rec[p.name].forEach((v) => write(p.list[1], v)); }
        else write(p.type, rec[p.name]);
      }
    }
  }

  const out = new Uint8Array(headerBytes.length + body.byteLength);
  out.set(headerBytes, 0);
  out.set(new Uint8Array(body), headerBytes.length);
  return out.buffer;
}

const XYZ = [{ name: 'x', type: 'float' }, { name: 'y', type: 'float' }, { name: 'z', type: 'float' }];
const FACE_PROP = [{ name: 'vertex_indices', list: ['uchar', 'int'] }];
const MTV_PROPS = [{ name: 'tx', type: 'uchar' }, { name: 'u', type: 'float' }, { name: 'v', type: 'float' }];
const MTF_PROPS = [{ name: 'tx', type: 'uchar' }, { name: 'tn', type: 'uint' }, { name: 'texture_vertex_indices', list: ['uchar', 'int'] }];

/** Deterministic PRNG (mulberry32) so the random-mesh comparisons are reproducible. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Random mesh element specs covering: float/double/ushort layouts, optional
 * colours and normals, polygons of 0-5 corners (fan triangulation), extra scalar
 * properties on the face element, textured meshes with UV seams, texture-face
 * counts that do not match (hasTexture=false), and an unknown element with a list.
 */
function randomMeshElements(seed) {
  const rnd = mulberry32(seed);
  const int = (n) => Math.floor(rnd() * n);
  const V = 3 + int(40);
  const coord = rnd() < 0.5 ? 'float' : 'double';
  const withColor = rnd() < 0.5;
  const withNormal = rnd() < 0.5;
  const textured = rnd() < 0.5;
  const texFacesMatch = rnd() < 0.8;

  const vertexProps = [{ name: 'x', type: coord }, { name: 'y', type: coord }, { name: 'z', type: coord }];
  if (rnd() < 0.3) vertexProps.unshift({ name: 'flag', type: 'ushort' });
  if (withNormal) vertexProps.push({ name: 'nx', type: 'float' }, { name: 'ny', type: 'float' }, { name: 'nz', type: 'float' });
  if (withColor) vertexProps.push({ name: 'red', type: 'uchar' }, { name: 'green', type: 'uchar' }, { name: 'blue', type: 'uchar' });
  const vertices = Array.from({ length: V }, () => {
    const rec = {};
    for (const p of vertexProps) {
      if (p.name === 'flag') rec[p.name] = int(65536);
      else if (p.type === 'uchar') rec[p.name] = int(256);
      else rec[p.name] = rnd() * 2 - 1;
    }
    return rec;
  });

  // Polygon sizes: mostly triangles, sometimes quads/pentagons, rarely degenerate.
  const sizes = Array.from({ length: 1 + int(60) }, () => [0, 1, 2, 3, 3, 3, 4, 5][int(8)]);
  sizes[0] = 3; // at least one triangle, or the parser rejects the mesh
  const polyIdx = (n) => Array.from({ length: n }, () => int(V));
  const faceRecords = sizes.map((n) => ({ flags: int(256), vertex_indices: polyIdx(n) }));

  const elements = [{
    name: 'vertex', props: vertexProps, records: vertices,
  }];
  if (rnd() < 0.3) {
    elements.push({ name: 'material', props: [{ name: 'id', type: 'ushort' }, { name: 'weights', list: ['uchar', 'float'] }], records: [
      { id: 7, weights: [0.5, 0.25] }, { id: 9, weights: [] },
    ] });
  }
  elements.push({
    name: 'face', props: [{ name: 'flags', type: 'uchar' }, ...FACE_PROP], records: faceRecords,
  });

  if (textured) {
    const M = 1 + int(V * 2);
    elements.push({
      name: 'multi_texture_vertex', props: MTV_PROPS,
      records: Array.from({ length: M }, () => ({ tx: 0, u: rnd(), v: rnd() })),
    });
    elements.push({
      name: 'multi_texture_face', props: MTF_PROPS,
      records: sizes.map((n) => ({
        tx: 0,
        tn: 0,
        texture_vertex_indices: Array.from({ length: texFacesMatch ? n : int(5) }, () => int(M)),
      })),
    });
  }
  return elements;
}

/** Element-by-element equality with NaN === NaN and exact typed-array values. */
function sameMesh(a, b) {
  const keys = ['vertexCount', 'indexFormat', 'hasTexture'];
  if (keys.some((k) => a[k] !== b[k])) return false;
  for (const k of ['positions', 'normals', 'texCoords', 'colors', 'indices']) {
    if (a[k] === null || b[k] === null) { if (a[k] !== b[k]) return false; continue; }
    if (a[k].constructor !== b[k].constructor || a[k].length !== b[k].length) return false;
    for (let i = 0; i < a[k].length; i++) if (!Object.is(a[k][i], b[k][i])) return false;
  }
  if (a.bounds === null || b.bounds === null) return a.bounds === b.bounds;
  return Object.is(a.bounds.radius, b.bounds.radius)
    && a.bounds.center.every((v, i) => Object.is(v, b.bounds.center[i]));
}

// ---------------------------------------------------------------------------
// Oracle: original parser (verbatim except the renamed entry point).
// ---------------------------------------------------------------------------
// PLY property type -> { size in bytes, DataView getter name }.
const PLY_TYPES = {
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

const HEADER_TERMINATOR = 'end_header\n';

/**
 * Parses the ASCII header into an ordered list of elements and their properties.
 * @param {Uint8Array} bytes
 */
function parseHeader(bytes) {
    const headerLimit = Math.min(bytes.length, 128 * 1024);
    const headerText = new TextDecoder('ascii').decode(bytes.subarray(0, headerLimit));
    const terminatorIdx = headerText.indexOf(HEADER_TERMINATOR);
    if (terminatorIdx === -1) throw new Error('Invalid PLY: missing "end_header".');
    const dataOffset = terminatorIdx + HEADER_TERMINATOR.length;

    const lines = headerText.slice(0, terminatorIdx).split('\n').map((l) => l.replace(/\r$/, '').trim());
    if (lines[0] !== 'ply') throw new Error('Invalid PLY: missing "ply" magic.');

    let littleEndian = true;
    const elements = [];
    let current = null;

    for (const line of lines) {
        if (line.startsWith('format ')) {
            const fmt = line.split(/\s+/)[1];
            if (fmt === 'ascii') throw new Error('ASCII PLY is not supported; expected binary_little_endian.');
            littleEndian = fmt !== 'binary_big_endian';
        } else if (line.startsWith('element ')) {
            const [, name, count] = line.split(/\s+/);
            current = { name, count: parseInt(count, 10), props: [] };
            elements.push(current);
        } else if (line.startsWith('property ') && current) {
            const parts = line.split(/\s+/);
            if (parts[1] === 'list') {
                // property list <countType> <itemType> <name>
                const countType = PLY_TYPES[parts[2]];
                const itemType = PLY_TYPES[parts[3]];
                if (!countType || !itemType) throw new Error(`Unsupported PLY list types: ${parts[2]} ${parts[3]}`);
                current.props.push({ name: parts[4], list: { countType, itemType } });
            } else {
                const type = PLY_TYPES[parts[1]];
                if (!type) throw new Error(`Unsupported PLY property type: ${parts[1]}`);
                current.props.push({ name: parts[2], type });
            }
        }
    }

    return { elements, dataOffset, littleEndian };
}

/**
 * Parses a binary triangle-mesh `.ply` ArrayBuffer.
 *
 * @param {ArrayBuffer} arrayBuffer
 * @returns {{
 *   positions: Float32Array, normals: Float32Array, texCoords: Float32Array,
 *   colors: Float32Array|null, indices: Uint32Array, vertexCount: number,
 *   indexFormat: 'uint32', hasTexture: boolean,
 *   bounds: { center: [number,number,number], radius: number } | null
 * }}  `vertexCount` is the number of INDICES to draw (indices.length).
 */
function oracleParseMeshPly(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    const { elements, dataOffset, littleEndian } = parseHeader(bytes);
    const view = new DataView(arrayBuffer);
    const LE = littleEndian;
    let cursor = dataOffset;

    const readScalar = (type) => {
        const v = view[type.get](cursor, LE);
        cursor += type.size;
        return v;
    };

    // Reads one record of `el`, returning a { propName: value | number[] } object.
    const readRecord = (el) => {
        const rec = {};
        for (const p of el.props) {
            if (p.list) {
                const n = readScalar(p.list.countType);
                const arr = new Array(n);
                for (let j = 0; j < n; j++) arr[j] = readScalar(p.list.itemType);
                rec[p.name] = arr;
            } else {
                rec[p.name] = readScalar(p.type);
            }
        }
        return rec;
    };

    let srcPositions = null, srcColors = null, srcNormals = null, srcVertexCount = 0;
    const faces = [];       // triangles as [v0, v1, v2] (indices into srcPositions)
    const texFaces = [];    // parallel triangles as [t0, t1, t2] (indices into mtv*)
    let mtvU = null, mtvV = null;

    for (const el of elements) {
        if (el.name === 'vertex') {
            srcVertexCount = el.count;
            srcPositions = new Float32Array(el.count * 3);
            const hasColor = el.props.some((p) => p.name === 'red');
            const hasNormal = el.props.some((p) => p.name === 'nx');
            if (hasColor) srcColors = new Float32Array(el.count * 3);
            if (hasNormal) srcNormals = new Float32Array(el.count * 3);
            for (let i = 0; i < el.count; i++) {
                const r = readRecord(el);
                srcPositions[i * 3] = r.x; srcPositions[i * 3 + 1] = r.y; srcPositions[i * 3 + 2] = r.z;
                if (hasColor) { srcColors[i * 3] = r.red / 255; srcColors[i * 3 + 1] = r.green / 255; srcColors[i * 3 + 2] = r.blue / 255; }
                if (hasNormal) { srcNormals[i * 3] = r.nx; srcNormals[i * 3 + 1] = r.ny; srcNormals[i * 3 + 2] = r.nz; }
            }
        } else if (el.name === 'face') {
            for (let i = 0; i < el.count; i++) {
                const idx = readRecord(el).vertex_indices;
                for (let k = 1; k + 1 < idx.length; k++) faces.push([idx[0], idx[k], idx[k + 1]]); // fan-triangulate
            }
        } else if (el.name === 'multi_texture_vertex') {
            mtvU = new Float32Array(el.count);
            mtvV = new Float32Array(el.count);
            for (let i = 0; i < el.count; i++) {
                const r = readRecord(el);
                mtvU[i] = r.u; mtvV[i] = r.v;
            }
        } else if (el.name === 'multi_texture_face') {
            for (let i = 0; i < el.count; i++) {
                const idx = readRecord(el).texture_vertex_indices;
                for (let k = 1; k + 1 < idx.length; k++) texFaces.push([idx[0], idx[k], idx[k + 1]]);
            }
        } else {
            for (let i = 0; i < el.count; i++) readRecord(el); // skip unknown element
        }
    }

    if (!srcPositions || faces.length === 0) {
        throw new Error('PLY is not a triangle mesh (no vertex/face data).');
    }

    const hasTexture = !!(mtvU && texFaces.length === faces.length);
    const mtvCount = mtvU ? mtvU.length : 0;

    // De-duplicate corners. Textured meshes key on (vertexIndex, texVertexIndex)
    // to preserve UV seams; otherwise the mesh vertices are used directly.
    const dedup = new Map();
    const maxOut = faces.length * 3;
    const outPos = new Float32Array(maxOut * 3);
    const outUV = new Float32Array(maxOut * 2);
    const outCol = srcColors ? new Float32Array(maxOut * 3) : null;
    const indices = new Uint32Array(maxOut);
    let outN = 0;

    for (let f = 0; f < faces.length; f++) {
        const vTri = faces[f];
        const tTri = hasTexture ? texFaces[f] : null;
        for (let c = 0; c < 3; c++) {
            const vIdx = vTri[c];
            const tIdx = tTri ? tTri[c] : 0;
            const key = hasTexture ? vIdx * mtvCount + tIdx : vIdx;
            let outIdx = dedup.get(key);
            if (outIdx === undefined) {
                outIdx = outN++;
                dedup.set(key, outIdx);
                outPos[outIdx * 3] = srcPositions[vIdx * 3];
                outPos[outIdx * 3 + 1] = srcPositions[vIdx * 3 + 1];
                outPos[outIdx * 3 + 2] = srcPositions[vIdx * 3 + 2];
                if (hasTexture) { outUV[outIdx * 2] = mtvU[tIdx]; outUV[outIdx * 2 + 1] = mtvV[tIdx]; }
                if (outCol) { outCol[outIdx * 3] = srcColors[vIdx * 3]; outCol[outIdx * 3 + 1] = srcColors[vIdx * 3 + 1]; outCol[outIdx * 3 + 2] = srcColors[vIdx * 3 + 2]; }
            }
            indices[f * 3 + c] = outIdx;
        }
    }

    const positions = outPos.slice(0, outN * 3);
    const texCoords = outUV.slice(0, outN * 2);
    const colors = outCol ? outCol.slice(0, outN * 3) : null;

    // Remap file-provided normals when they map cleanly to output vertices
    // (non-textured meshes key the de-dup on the plain vertex index); otherwise
    // derive area-weighted normals from the triangles.
    let normals;
    if (srcNormals && !hasTexture) {
        normals = new Float32Array(outN * 3);
        dedup.forEach((outIdx, vIdx) => {
            normals[outIdx * 3] = srcNormals[vIdx * 3];
            normals[outIdx * 3 + 1] = srcNormals[vIdx * 3 + 1];
            normals[outIdx * 3 + 2] = srcNormals[vIdx * 3 + 2];
        });
    } else {
        normals = computeNormals(positions, indices, outN);
    }

    return {
        positions, normals, texCoords, colors, indices,
        vertexCount: indices.length,
        indexFormat: 'uint32', // indices is a Uint32Array (meshes routinely exceed 65 535 verts)
        hasTexture,
        bounds: computeBounds(srcPositions, srcVertexCount),
    };
}

/** Area-weighted per-output-vertex normals derived from the triangles. */
function computeNormals(positions, indices, count) {
    const normals = new Float32Array(count * 3);

    for (let i = 0; i < indices.length; i += 3) {
        const a = indices[i], b = indices[i + 1], c = indices[i + 2];
        const ax = positions[a * 3], ay = positions[a * 3 + 1], az = positions[a * 3 + 2];
        const bx = positions[b * 3], by = positions[b * 3 + 1], bz = positions[b * 3 + 2];
        const cx = positions[c * 3], cy = positions[c * 3 + 1], cz = positions[c * 3 + 2];
        const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
        const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
        // Cross product (not normalized — magnitude weights by triangle area).
        const nx = e1y * e2z - e1z * e2y;
        const ny = e1z * e2x - e1x * e2z;
        const nz = e1x * e2y - e1y * e2x;
        normals[a * 3] += nx; normals[a * 3 + 1] += ny; normals[a * 3 + 2] += nz;
        normals[b * 3] += nx; normals[b * 3 + 1] += ny; normals[b * 3 + 2] += nz;
        normals[c * 3] += nx; normals[c * 3 + 1] += ny; normals[c * 3 + 2] += nz;
    }

    for (let i = 0; i < count; i++) {
        const x = normals[i * 3], y = normals[i * 3 + 1], z = normals[i * 3 + 2];
        const len = Math.hypot(x, y, z);
        if (len > 1e-8) { normals[i * 3] = x / len; normals[i * 3 + 1] = y / len; normals[i * 3 + 2] = z / len; }
        else { normals[i * 3] = 0; normals[i * 3 + 1] = 0; normals[i * 3 + 2] = 1; }
    }
    return normals;
}

function computeBounds(positions, count) {
    if (count === 0) return null;
    let cx = 0, cy = 0, cz = 0;
    for (let i = 0; i < count; i++) { cx += positions[i * 3]; cy += positions[i * 3 + 1]; cz += positions[i * 3 + 2]; }
    const center = [cx / count, cy / count, cz / count];
    let radius = 0;
    for (let i = 0; i < count; i++) {
        const d = Math.hypot(positions[i * 3] - center[0], positions[i * 3 + 1] - center[1], positions[i * 3 + 2] - center[2]);
        if (d > radius) radius = d;
    }
    return { center, radius };
}

describe('parseMeshPly', () => {
  test('parses a textured triangle (multi-texture indirect UVs)', () => {
    const buf = encodeMeshPly([
      { name: 'vertex', props: XYZ, records: [
        { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 0, y: 1, z: 0 },
      ] },
      { name: 'face', props: FACE_PROP, records: [{ vertex_indices: [0, 1, 2] }] },
      { name: 'multi_texture_vertex', props: MTV_PROPS, records: [
        { tx: 0, u: 0, v: 0 }, { tx: 0, u: 1, v: 0 }, { tx: 0, u: 0, v: 1 },
      ] },
      { name: 'multi_texture_face', props: MTF_PROPS, records: [{ tx: 0, tn: 0, texture_vertex_indices: [0, 1, 2] }] },
    ]);

    const m = parseMeshPly(buf);
    expect(m.hasTexture).toBe(true);
    expect(m.vertexCount).toBe(3);                       // index count
    expect(Array.from(m.indices)).toEqual([0, 1, 2]);
    expect(m.indices).toBeInstanceOf(Uint32Array);
    expect(m.indexFormat).toBe('uint32');
    expect(Array.from(m.positions)).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    expect(Array.from(m.texCoords)).toEqual([0, 0, 1, 0, 0, 1]);
    expect(m.colors).toBeNull();
    // CCW triangle in the z=0 plane -> +z normal.
    expect(Array.from(m.normals.slice(0, 3))).toEqual([0, 0, 1]);
    expect(m.bounds.center).toEqual([1 / 3, 1 / 3, 0]);
  });

  test('parses per-vertex colors and triangulates a quad face', () => {
    const buf = encodeMeshPly([
      { name: 'vertex', props: [...XYZ,
        { name: 'red', type: 'uchar' }, { name: 'green', type: 'uchar' }, { name: 'blue', type: 'uchar' }], records: [
        { x: 0, y: 0, z: 0, red: 255, green: 0, blue: 0 },
        { x: 1, y: 0, z: 0, red: 0, green: 255, blue: 0 },
        { x: 1, y: 1, z: 0, red: 0, green: 0, blue: 255 },
        { x: 0, y: 1, z: 0, red: 255, green: 255, blue: 255 },
      ] },
      { name: 'face', props: FACE_PROP, records: [{ vertex_indices: [0, 1, 2, 3] }] }, // quad
    ]);

    const m = parseMeshPly(buf);
    expect(m.hasTexture).toBe(false);
    // Quad -> fan -> 2 triangles -> 6 indices, but only 4 unique vertices.
    expect(m.vertexCount).toBe(6);
    expect(Array.from(m.indices)).toEqual([0, 1, 2, 0, 2, 3]);
    expect(m.positions).toHaveLength(4 * 3);
    expect(Array.from(m.colors.slice(0, 3))).toEqual([1, 0, 0]);
    expect(Array.from(m.texCoords)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });

  test('splits a shared vertex across a UV seam into distinct output vertices', () => {
    // Two triangles share edge (v1,v2); vertex 2 gets a different tex-vertex in
    // each face (indices 2 vs 4), so it must become two output vertices.
    const buf = encodeMeshPly([
      { name: 'vertex', props: XYZ, records: [
        { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 1, y: 1, z: 0 }, { x: 2, y: 1, z: 0 },
      ] },
      { name: 'face', props: FACE_PROP, records: [
        { vertex_indices: [0, 1, 2] }, { vertex_indices: [1, 3, 2] },
      ] },
      { name: 'multi_texture_vertex', props: MTV_PROPS, records: [
        { tx: 0, u: 0, v: 0 }, { tx: 0, u: 1, v: 0 }, { tx: 0, u: 1, v: 1 },
        { tx: 0, u: 0.5, v: 0 }, { tx: 0, u: 0.9, v: 1 },
      ] },
      { name: 'multi_texture_face', props: MTF_PROPS, records: [
        { tx: 0, tn: 0, texture_vertex_indices: [0, 1, 2] },
        { tx: 0, tn: 0, texture_vertex_indices: [1, 3, 4] }, // vertex 2 -> tex-vertex 4 (seam)
      ] },
    ]);

    const m = parseMeshPly(buf);
    expect(m.vertexCount).toBe(6);            // 2 triangles
    // 6 corners, one (vertex,texvertex) pair repeats (vertex 1 shares tex-vertex 1),
    // so unique output vertices = 5.
    expect(m.positions).toHaveLength(5 * 3);
  });

  test('rejects a non-mesh (splat) PLY', () => {
    const buf = encodeMeshPly([
      { name: 'vertex', props: XYZ, records: [{ x: 0, y: 0, z: 0 }] },
    ]);
    expect(() => parseMeshPly(buf)).toThrow(/not a triangle mesh/);
  });

  test('rejects an ASCII PLY', () => {
    const text = 'ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n';
    expect(() => parseMeshPly(new TextEncoder().encode(text).buffer)).toThrow(/ASCII PLY is not supported/);
  });

  test('rejects a face index outside the vertex range', () => {
    const buf = encodeMeshPly([
      { name: 'vertex', props: XYZ, records: [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }] },
      { name: 'face', props: FACE_PROP, records: [{ vertex_indices: [0, 1, 7] }] },
    ]);
    expect(() => parseMeshPly(buf)).toThrow(/out of range/);
  });

  test('missing colour channels read as NaN, as in the original parser', () => {
    const elements = () => [
      { name: 'vertex', props: [...XYZ, { name: 'red', type: 'uchar' }], records: [
        { x: 0, y: 0, z: 0, red: 255 }, { x: 1, y: 0, z: 0, red: 0 }, { x: 0, y: 1, z: 0, red: 9 },
      ] },
      { name: 'face', props: FACE_PROP, records: [{ vertex_indices: [0, 1, 2] }] },
    ];
    const buf = encodeMeshPly(elements());
    const m = parseMeshPly(buf);
    expect(m.colors[0]).toBe(1);
    expect(Number.isNaN(m.colors[1])).toBe(true);
    expect(sameMesh(oracleParseMeshPly(buf), m)).toBe(true);
  });

  test('matches the original object-based parser on random meshes (plain, textured, big-endian)', () => {
    for (let seed = 1; seed <= 120; seed++) {
      const buf = encodeMeshPly(randomMeshElements(seed), { bigEndian: seed % 3 === 0 });
      const expected = oracleParseMeshPly(buf);
      const actual = parseMeshPly(buf);
      if (!sameMesh(expected, actual)) throw new Error(`mismatch for seed ${seed}`);
    }
  });

  test('random meshes exercise both textured and untextured paths', () => {
    const flags = Array.from({ length: 120 }, (_, i) => parseMeshPly(encodeMeshPly(randomMeshElements(i + 1))).hasTexture);
    expect(flags).toContain(true);
    expect(flags).toContain(false);
  });
});

describe('meshTransferables', () => {
  test('lists each array buffer once: positions, normals, texCoords, indices and colors when present', () => {
    const plain = parseMeshPly(encodeMeshPly([
      { name: 'vertex', props: [...XYZ, { name: 'red', type: 'uchar' }, { name: 'green', type: 'uchar' }, { name: 'blue', type: 'uchar' }], records: [
        { x: 0, y: 0, z: 0, red: 1, green: 2, blue: 3 }, { x: 1, y: 0, z: 0, red: 1, green: 2, blue: 3 }, { x: 0, y: 1, z: 0, red: 1, green: 2, blue: 3 },
      ] },
      { name: 'face', props: FACE_PROP, records: [{ vertex_indices: [0, 1, 2] }] },
    ]));
    const list = meshTransferables(plain);
    expect(list).toEqual([plain.positions.buffer, plain.normals.buffer, plain.texCoords.buffer, plain.indices.buffer, plain.colors.buffer]);
    expect(new Set(list).size).toBe(list.length);
  });
});
