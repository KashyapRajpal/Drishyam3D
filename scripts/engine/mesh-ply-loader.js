/**
 * @file Pure parser for binary triangle-mesh `.ply` files (as opposed to the
 *       3D-Gaussian-splat `.ply` handled by ply-loader.js).
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 *
 * Handles the generic mesh layout plus the Artec 3D-scanner multi-texture
 * extension:
 *   element vertex              x y z [red green blue] [nx ny nz]
 *   element face                list vertex_indices
 *   element multi_texture_vertex   tx u v            (texture coordinates)
 *   element multi_texture_face     tx tn list texture_vertex_indices
 *
 * UVs are indexed indirectly: each face carries its own texture-vertex indices,
 * so a mesh vertex can have different UVs in different faces (texture seams). We
 * resolve this by de-duplicating on the (vertexIndex, texVertexIndex) pair,
 * producing one GPU vertex per unique corner and a Uint32 index buffer.
 *
 * Records are read straight from a DataView into typed arrays (no per-record
 * objects or per-face arrays), so a 300k-vertex / 600k-face mesh parses in a few
 * hundred milliseconds. Output is identical to the original object-based parser.
 *
 * Like ply-loader.js this is GPU-free: it returns plain typed arrays the facade
 * uploads. It does NOT reorient the scene (no axis flip). Runs on the main
 * thread here; splat-worker.js calls it off-thread (`'mesh-ply'` request).
 */

// PLY property type -> { size in bytes, kind: the DataView getter to use (see readScalar) }.
const PLY_TYPES = {
    char:   { size: 1, kind: 'i8' },
    uchar:  { size: 1, kind: 'u8' },
    int8:   { size: 1, kind: 'i8' },
    uint8:  { size: 1, kind: 'u8' },
    short:  { size: 2, kind: 'i16' },
    ushort: { size: 2, kind: 'u16' },
    int16:  { size: 2, kind: 'i16' },
    uint16: { size: 2, kind: 'u16' },
    int:    { size: 4, kind: 'i32' },
    uint:   { size: 4, kind: 'u32' },
    int32:  { size: 4, kind: 'i32' },
    uint32: { size: 4, kind: 'u32' },
    float:  { size: 4, kind: 'f32' },
    float32:{ size: 4, kind: 'f32' },
    double: { size: 8, kind: 'f64' },
    float64:{ size: 8, kind: 'f64' },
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

/** Sequential reader over the binary body. `pos` advances as values are read. */
function bodyReader(arrayBuffer, offset, littleEndian) {
    return { view: new DataView(arrayBuffer), pos: offset, littleEndian };
}

// Direct DataView calls per kind (not a dynamic `.call`), so the hot loops stay monomorphic.
function readScalar(r, type) {
    const { view, pos } = r;
    const le = r.littleEndian;
    let v;
    switch (type.kind) {
        case 'i8': v = view.getInt8(pos); break;
        case 'u8': v = view.getUint8(pos); break;
        case 'i16': v = view.getInt16(pos, le); break;
        case 'u16': v = view.getUint16(pos, le); break;
        case 'i32': v = view.getInt32(pos, le); break;
        case 'u32': v = view.getUint32(pos, le); break;
        case 'f32': v = view.getFloat32(pos, le); break;
        default: v = view.getFloat64(pos, le);
    }
    r.pos = pos + type.size;
    return v;
}

/** Index of the last property called `name` (later duplicates win), or -1. */
function lastSlot(props, name) {
    for (let j = props.length - 1; j >= 0; j--) if (props[j].name === name) return j;
    return -1;
}

/** Value of slot `j` in a record, or NaN when the file does not declare it. */
function pick(vals, j) {
    return j < 0 ? NaN : vals[j];
}

/**
 * Reads one record. Scalar values go to `vals[j]`. The items of the list at
 * `listSlot` go to `items.data` and their count is returned; other lists are
 * skipped (their slot in `vals` is left untouched).
 */
function readRecord(r, props, vals, listSlot, items) {
    let count = 0;
    for (let j = 0; j < props.length; j++) {
        const p = props[j];
        if (!p.list) {
            vals[j] = readScalar(r, p.type);
            continue;
        }
        const n = readScalar(r, p.list.countType);
        if (j === listSlot) {
            if (n > items.data.length) items.data = new Float64Array(n * 2);
            for (let k = 0; k < n; k++) items.data[k] = readScalar(r, p.list.itemType);
            count = n;
        } else {
            r.pos += n * p.list.itemType.size;
        }
    }
    return count;
}

/** Growable list of raw triangle-corner indices (3 values per triangle). */
class CornerList {
    constructor(capacity) {
        this.data = new Float64Array(Math.max(3, capacity));
        this.length = 0;
    }

    push3(a, b, c) {
        if (this.length + 3 > this.data.length) {
            const grown = new Float64Array(this.data.length * 2);
            grown.set(this.data);
            this.data = grown;
        }
        const d = this.data;
        const o = this.length;
        d[o] = a;
        d[o + 1] = b;
        d[o + 2] = c;
        this.length = o + 3;
    }
}

/**
 * Reads a polygon element and fan-triangulates each record's list `listName`.
 * @returns {CornerList} triangles as raw corner indices, in file order.
 */
function readPolygons(r, el, listName, items) {
    const out = new CornerList(el.count * 3);
    const vals = new Float64Array(el.props.length);
    const slot = lastSlot(el.props, listName);
    for (let i = 0; i < el.count; i++) {
        const n = readRecord(r, el.props, vals, slot, items);
        const d = items.data;
        for (let k = 1; k + 1 < n; k++) out.push3(d[0], d[k], d[k + 1]); // fan-triangulate
    }
    return out;
}

function checkIndex(value, limit, what) {
    if (!(value >= 0 && value < limit)) throw new Error(`Invalid PLY: ${what} index ${value} out of range.`);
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
export function parseMeshPly(arrayBuffer) {
    const { elements, dataOffset, littleEndian } = parseHeader(new Uint8Array(arrayBuffer));
    const r = bodyReader(arrayBuffer, dataOffset, littleEndian);
    const items = { data: new Float64Array(16) }; // scratch for one polygon's list

    let srcPositions = null, srcColors = null, srcNormals = null, srcVertexCount = 0;
    let faceCorners = null;   // triangles -> corner vertex indices (into srcPositions)
    let texCorners = null;    // parallel triangles -> texture-vertex indices (into mtv*)
    let mtvU = null, mtvV = null;

    for (const el of elements) {
        if (el.name === 'vertex') {
            srcVertexCount = el.count;
            srcPositions = new Float32Array(el.count * 3);
            const hasColor = el.props.some((p) => p.name === 'red');
            const hasNormal = el.props.some((p) => p.name === 'nx');
            if (hasColor) srcColors = new Float32Array(el.count * 3);
            if (hasNormal) srcNormals = new Float32Array(el.count * 3);
            const sx = lastSlot(el.props, 'x'), sy = lastSlot(el.props, 'y'), sz = lastSlot(el.props, 'z');
            const sr = lastSlot(el.props, 'red'), sg = lastSlot(el.props, 'green'), sb = lastSlot(el.props, 'blue');
            const snx = lastSlot(el.props, 'nx'), sny = lastSlot(el.props, 'ny'), snz = lastSlot(el.props, 'nz');
            const vals = new Float64Array(el.props.length);
            for (let i = 0; i < el.count; i++) {
                readRecord(r, el.props, vals, -1, items);
                const o = i * 3;
                srcPositions[o] = pick(vals, sx);
                srcPositions[o + 1] = pick(vals, sy);
                srcPositions[o + 2] = pick(vals, sz);
                if (hasColor) {
                    srcColors[o] = pick(vals, sr) / 255;
                    srcColors[o + 1] = pick(vals, sg) / 255;
                    srcColors[o + 2] = pick(vals, sb) / 255;
                }
                if (hasNormal) {
                    srcNormals[o] = pick(vals, snx);
                    srcNormals[o + 1] = pick(vals, sny);
                    srcNormals[o + 2] = pick(vals, snz);
                }
            }
        } else if (el.name === 'face') {
            faceCorners = readPolygons(r, el, 'vertex_indices', items);
        } else if (el.name === 'multi_texture_vertex') {
            mtvU = new Float32Array(el.count);
            mtvV = new Float32Array(el.count);
            const su = lastSlot(el.props, 'u'), sv = lastSlot(el.props, 'v');
            const vals = new Float64Array(el.props.length);
            for (let i = 0; i < el.count; i++) {
                readRecord(r, el.props, vals, -1, items);
                mtvU[i] = pick(vals, su);
                mtvV[i] = pick(vals, sv);
            }
        } else if (el.name === 'multi_texture_face') {
            texCorners = readPolygons(r, el, 'texture_vertex_indices', items);
        } else {
            // Unknown element: read past its records.
            const vals = new Float64Array(el.props.length);
            for (let i = 0; i < el.count; i++) readRecord(r, el.props, vals, -1, items);
        }
    }

    if (!srcPositions || !faceCorners || faceCorners.length === 0) {
        throw new Error('PLY is not a triangle mesh (no vertex/face data).');
    }

    // Texture coordinates apply only when every triangle has a texture triangle.
    const hasTexture = !!(mtvU && texCorners && texCorners.length === faceCorners.length);
    const mtvCount = mtvU ? mtvU.length : 0;

    // De-duplicate corners. Textured meshes key on (vertexIndex, texVertexIndex) to
    // preserve UV seams; otherwise the mesh vertices are used directly. Output
    // vertices are numbered in order of first use, so the index buffer is stable.
    const cornerCount = faceCorners.length;
    const fc = faceCorners.data;
    const tc = hasTexture ? texCorners.data : null;
    const indices = new Uint32Array(cornerCount);
    const outSrc = new Uint32Array(cornerCount);             // out vertex -> source vertex
    const outTex = hasTexture ? new Uint32Array(cornerCount) : null; // out vertex -> texture vertex
    const seenPlain = hasTexture ? null : new Int32Array(srcVertexCount).fill(-1);
    // Textured: most mesh vertices have one UV, so the first output vertex per mesh
    // vertex lives in typed arrays; only a second UV on the same vertex (a seam) uses `seams`.
    const firstOut = hasTexture ? new Int32Array(srcVertexCount).fill(-1) : null;
    const firstTex = hasTexture ? new Uint32Array(srcVertexCount) : null;
    const seams = hasTexture ? new Map() : null;
    let outN = 0;

    for (let c = 0; c < cornerCount; c++) {
        const vIdx = fc[c];
        checkIndex(vIdx, srcVertexCount, 'vertex');
        let outIdx;
        if (hasTexture) {
            const tIdx = tc[c];
            checkIndex(tIdx, mtvCount, 'texture vertex');
            outIdx = firstOut[vIdx];
            if (outIdx < 0) {
                outIdx = outN++;
                firstOut[vIdx] = outIdx;
                firstTex[vIdx] = tIdx;
                outSrc[outIdx] = vIdx;
                outTex[outIdx] = tIdx;
            } else if (firstTex[vIdx] !== tIdx) {
                const key = vIdx * mtvCount + tIdx;
                const seam = seams.get(key);
                if (seam !== undefined) {
                    outIdx = seam;
                } else {
                    outIdx = outN++;
                    seams.set(key, outIdx);
                    outSrc[outIdx] = vIdx;
                    outTex[outIdx] = tIdx;
                }
            }
        } else {
            outIdx = seenPlain[vIdx];
            if (outIdx < 0) {
                outIdx = outN++;
                seenPlain[vIdx] = outIdx;
                outSrc[outIdx] = vIdx;
            }
        }
        indices[c] = outIdx;
    }

    const positions = new Float32Array(outN * 3);
    const texCoords = new Float32Array(outN * 2);
    const colors = srcColors ? new Float32Array(outN * 3) : null;
    for (let o = 0; o < outN; o++) {
        const v = outSrc[o] * 3;
        positions[o * 3] = srcPositions[v];
        positions[o * 3 + 1] = srcPositions[v + 1];
        positions[o * 3 + 2] = srcPositions[v + 2];
        if (hasTexture) {
            const t = outTex[o];
            texCoords[o * 2] = mtvU[t];
            texCoords[o * 2 + 1] = mtvV[t];
        }
        if (colors) {
            colors[o * 3] = srcColors[v];
            colors[o * 3 + 1] = srcColors[v + 1];
            colors[o * 3 + 2] = srcColors[v + 2];
        }
    }

    // Remap file-provided normals when they map cleanly to output vertices
    // (non-textured meshes key the de-dup on the plain vertex index); otherwise
    // derive area-weighted normals from the triangles.
    let normals;
    if (srcNormals && !hasTexture) {
        normals = new Float32Array(outN * 3);
        for (let o = 0; o < outN; o++) {
            const v = outSrc[o] * 3;
            normals[o * 3] = srcNormals[v];
            normals[o * 3 + 1] = srcNormals[v + 1];
            normals[o * 3 + 2] = srcNormals[v + 2];
        }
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

/**
 * Transferable ArrayBuffers of a parsed mesh, for zero-copy `postMessage`.
 * Every array from `parseMeshPly` owns its buffer, so none is listed twice.
 * @param {ReturnType<typeof parseMeshPly>} mesh
 * @returns {ArrayBuffer[]}
 */
export function meshTransferables(mesh) {
    const transfers = [mesh.positions.buffer, mesh.normals.buffer, mesh.texCoords.buffer, mesh.indices.buffer];
    if (mesh.colors) transfers.push(mesh.colors.buffer);
    return transfers;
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
