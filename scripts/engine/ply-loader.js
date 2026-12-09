/**
 * @file Pure parser for binary 3D Gaussian Splatting `.ply` files.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 *
 * No GPU dependency — returns plain typed arrays (mirrors the data/GPU split in
 * geometry.js). This is the single function boundary a future WASM module can
 * replace without touching the renderer or shaders (see docs/gaussian-splatting-plan.md).
 */

// Zeroth-order spherical-harmonic constant: color = 0.5 + SH_C0 * f_dc.
export const SH_C0 = 0.28209479177387814;

export const sigmoid = (x) => 1 / (1 + Math.exp(-x));

// Non-DC SH coefficients per colour channel, by degree (3 for deg 1, +5 for deg 2, +7 for deg 3).
export const SH_REST_PER_CHANNEL = { 0: 0, 1: 3, 2: 8, 3: 15 };

/**
 * Per-channel indices of the non-DC SH basis functions that are ODD in y.
 *
 * `mirrorYInPlace` reflects a scene about the y axis. Spherical harmonics are fit
 * in the original space, so evaluating them against a view direction in the
 * mirrored space is wrong unless the basis functions that change sign under
 * y -> -y have their coefficients negated to match:
 *   deg 1: Y(1,-1) ~ y                     -> index 0
 *   deg 2: Y(2,-2) ~ xy, Y(2,-1) ~ yz      -> indices 3, 4
 *   deg 3: Y(3,-3) ~ y(3x²-y²),
 *          Y(3,-2) ~ xyz,
 *          Y(3,-1) ~ y(4z²-x²-y²)          -> indices 8, 9, 10
 */
export const SH_REST_FLIP_Y = new Set([0, 3, 4, 8, 9, 10]);

/**
 * Sign (+1 or -1) of each non-DC SH coefficient of `degree` under y -> -y: -1 for
 * the basis functions in SH_REST_FLIP_Y, +1 otherwise. Indexed by coefficient
 * (the rgb triple at `k * 3` in the coefficient-major packed layout).
 * Shared by mirrorYInPlace and mirrorShCoeffsY (splat-helpers.js).
 * @param {number} degree
 * @returns {Array<1|-1>}
 */
export function shMirrorYSigns(degree) {
    const count = SH_REST_PER_CHANNEL[degree] ?? 0;
    return Array.from({ length: count }, (_, k) => (SH_REST_FLIP_Y.has(k) ? -1 : 1));
}

/** Highest SH degree fully covered by `restPerChannel` stored coefficients. */
export function shDegreeFromRestCount(restPerChannel) {
    if (restPerChannel >= 15) return 3;
    if (restPerChannel >= 8) return 2;
    if (restPerChannel >= 3) return 1;
    return 0;
}

// Vertex properties read as scalars, in `vals` slot order (see parsePly).
const VERTEX_SCALARS = [
    'x', 'y', 'z',
    'f_dc_0', 'f_dc_1', 'f_dc_2',
    'opacity',
    'scale_0', 'scale_1', 'scale_2',
    'rot_0', 'rot_1', 'rot_2', 'rot_3',
];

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
 * Parses the ASCII header of a `.ply` buffer.
 * @param {Uint8Array} bytes
 * @returns {{ vertexCount: number, properties: Array<{name:string,type:object}>, stride: number, dataOffset: number, littleEndian: boolean }}
 */
function parseHeader(bytes) {
    // Locate the end of the header without decoding the whole (possibly huge) buffer.
    const headerLimit = Math.min(bytes.length, 64 * 1024);
    const headerText = new TextDecoder('ascii').decode(bytes.subarray(0, headerLimit));
    const terminatorIdx = headerText.indexOf(HEADER_TERMINATOR);
    if (terminatorIdx === -1) {
        throw new Error('Invalid PLY: missing "end_header".');
    }
    const dataOffset = terminatorIdx + HEADER_TERMINATOR.length;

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
            const type = PLY_TYPES[parts[1]];
            if (!type) throw new Error(`Unsupported PLY property type: ${parts[1]}`);
            properties.push({ name: parts[2], type });
        }
    }

    const stride = properties.reduce((sum, p) => sum + p.type.size, 0);
    return { vertexCount, properties, stride, dataOffset, littleEndian };
}

/**
 * Parses a binary 3DGS `.ply` ArrayBuffer into plain typed arrays with
 * activations applied (opacity=sigmoid, scale=exp, rotation normalized,
 * color from SH degree-0).
 *
 * This is a pure parser: it preserves the file's coordinate frame verbatim and
 * does NOT reorient the scene. Any axis flip is an explicit, optional step —
 * see `mirrorYInPlace` — applied by the caller after parsing.
 *
 * Non-DC spherical harmonics (`f_rest_*`) are read when present. In the file they
 * are channel-major (`f_rest_0..14` = R, `15..29` = G, `30..44` = B for degree 3);
 * `shCoeffs` re-interleaves them coefficient-major as consecutive rgb triples so
 * the shader can read one vec3 per coefficient.
 *
 * @param {ArrayBuffer} arrayBuffer
 * @returns {{
 *   positions: Float32Array, colors: Float32Array, opacities: Float32Array,
 *   scales: Float32Array, rotations: Float32Array, count: number,
 *   shCoeffs: Float32Array|null, shDegree: number,
 *   bounds: { center: [number,number,number], radius: number } | null
 * }}
 */
export function parsePly(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    const { vertexCount, properties, stride, dataOffset, littleEndian } = parseHeader(bytes);

    if (dataOffset + vertexCount * stride > bytes.length) {
        throw new Error('Invalid PLY: binary body shorter than header declares.');
    }

    // Per-property byte offset within a vertex record.
    const offsets = new Map();
    let running = 0;
    for (const p of properties) {
        offsets.set(p.name, { off: running, get: p.type.get });
        running += p.type.size;
    }

    const view = new DataView(arrayBuffer, dataOffset);

    // Read plan, resolved once before the vertex loop: every property the loop
    // needs becomes a numeric byte offset, so the per-vertex code does no name
    // lookup. The all-float32 little-endian case (every standard 3DGS file) calls
    // view.getFloat32 directly; any other layout takes the generic path, which
    // dispatches the DataView getter named by the property type.
    const fast = littleEndian && properties.every((p) => p.type.get === 'getFloat32');
    const has = VERTEX_SCALARS.map((name) => offsets.has(name));
    const plan = [];
    VERTEX_SCALARS.forEach((name, slot) => {
        const p = offsets.get(name);
        if (p) plan.push({ slot, off: p.off, get: p.get });
    });
    const vals = new Float64Array(VERTEX_SCALARS.length);

    const positions = new Float32Array(vertexCount * 3);
    const colors = new Float32Array(vertexCount * 3);
    const opacities = new Float32Array(vertexCount);
    const scales = new Float32Array(vertexCount * 3);
    const rotations = new Float32Array(vertexCount * 4);

    // --- Non-DC spherical harmonics ---------------------------------------
    // Count the contiguous f_rest_* run, then keep only the coefficients of the
    // highest degree the file fully covers (a partial degree is unusable).
    let restCount = 0;
    while (offsets.has(`f_rest_${restCount}`)) restCount++;
    const restPerChannel = Math.floor(restCount / 3);
    const shDegree = shDegreeFromRestCount(restPerChannel);
    const shPerChannel = SH_REST_PER_CHANNEL[shDegree];

    // Output order is coefficient-major rgb triples; resolve each source
    // property's offset and getter once, in that order.
    const shStride = shPerChannel * 3;
    const shOff = new Int32Array(shStride);
    const shGet = new Array(shStride);
    for (let k = 0; k < shPerChannel; k++) {
        for (let c = 0; c < 3; c++) {
            const n = k * 3 + c;
            const p = offsets.get(`f_rest_${c * restPerChannel + k}`);
            shOff[n] = p.off;
            shGet[n] = p.get;
        }
    }
    const shCoeffs = shPerChannel > 0 ? new Float32Array(vertexCount * shStride) : null;

    let cx = 0, cy = 0, cz = 0;

    for (let i = 0; i < vertexCount; i++) {
        const base = i * stride;

        for (let k = 0; k < plan.length; k++) {
            const { slot, off, get } = plan[k];
            vals[slot] = fast ? view.getFloat32(base + off, true) : view[get](base + off, littleEndian);
        }

        const x = has[0] ? vals[0] : 0;
        const y = has[1] ? vals[1] : 0;
        const z = has[2] ? vals[2] : 0;
        // Preserve the file's coordinate frame verbatim (see mirrorYInPlace for the flip).
        positions[i * 3 + 0] = x;
        positions[i * 3 + 1] = y;
        positions[i * 3 + 2] = z;
        cx += x; cy += y; cz += z;

        // Color from SH degree-0 DC term (default mid-grey if absent).
        colors[i * 3 + 0] = has[3] ? 0.5 + SH_C0 * vals[3] : 0.5;
        colors[i * 3 + 1] = has[4] ? 0.5 + SH_C0 * vals[4] : 0.5;
        colors[i * 3 + 2] = has[5] ? 0.5 + SH_C0 * vals[5] : 0.5;

        opacities[i] = has[6] ? sigmoid(vals[6]) : 1;

        scales[i * 3 + 0] = has[7] ? Math.exp(vals[7]) : 1;
        scales[i * 3 + 1] = has[8] ? Math.exp(vals[8]) : 1;
        scales[i * 3 + 2] = has[9] ? Math.exp(vals[9]) : 1;

        // Rotation quaternion stored as (rot_0..3); normalize and canonicalize (qw > 0).
        let qw = has[10] ? vals[10] : 1;
        let qx = has[11] ? vals[11] : 0;
        let qy = has[12] ? vals[12] : 0;
        let qz = has[13] ? vals[13] : 0;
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
            if (fast) {
                for (let n = 0; n < shStride; n++) shCoeffs[shBase + n] = view.getFloat32(base + shOff[n], true);
            } else {
                for (let n = 0; n < shStride; n++) shCoeffs[shBase + n] = view[shGet[n]](base + shOff[n], littleEndian);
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
 * Rescales a parsed cloud into a canonical space: centered on the origin with
 * radius 1, in place.
 *
 * Captures arrive at wildly different world scales — the cluster-fly scenes have
 * a radius of 0.18 — which forces every downstream constant to be either
 * per-asset or wrong: camera distance limits, near/far planes, wheel steps, cull
 * grid extents, distance-cull thresholds. Normalizing once at load makes all of
 * them fixed numbers.
 *
 * Uniform scale + translation, so only positions and scales move:
 *   - positions: p' = (p - center) / radius
 *   - scales:    s' = s / radius, which scales the covariance by 1/radius^2
 *     (packSplats builds Σ from s², so scaling s is the whole job)
 *   - rotations: invariant (a uniform scale commutes with rotation)
 *   - SH:        invariant — evaluated against a *normalized* view direction
 *   - opacity/colour: untouched
 *
 * Positions and scales MUST move together or the gaussians deform. The original
 * frame is preserved as `sourceTransform` so world coordinates stay recoverable
 * (a mesh sharing the scene is not normalized).
 *
 * @param {ReturnType<typeof parsePly>} parsed
 * @returns {typeof parsed} the same object, mutated.
 */
export function normalizeInPlace(parsed) {
    const { positions, scales, count, bounds } = parsed;
    // A degenerate cloud (empty, or every splat coincident) has no scale to
    // normalize by; leaving it untouched beats dividing by zero.
    if (!bounds || !(bounds.radius > 0)) return parsed;

    const [cx, cy, cz] = bounds.center;
    const inv = 1 / bounds.radius;

    for (let i = 0; i < count; i++) {
        positions[i * 3 + 0] = (positions[i * 3 + 0] - cx) * inv;
        positions[i * 3 + 1] = (positions[i * 3 + 1] - cy) * inv;
        positions[i * 3 + 2] = (positions[i * 3 + 2] - cz) * inv;
    }
    if (scales) {
        for (let i = 0; i < count * 3; i++) scales[i] *= inv;
    }

    parsed.sourceTransform = { center: [cx, cy, cz], radius: bounds.radius };
    parsed.bounds = { center: [0, 0, 0], radius: 1 };
    return parsed;
}

/**
 * Reflects a parsed splat cloud about the XZ plane (y -> -y), in place.
 *
 * This is the optional reorientation kept out of `parsePly` so the parser stays a
 * pure passthrough. A reflection is not a rotation, so it must be applied
 * consistently to every orientation-bearing quantity or the gaussians end up
 * inconsistent with their positions (the bug that made mirrored asymmetric scenes
 * look scrambled):
 *   - positions:   y -> -y
 *   - rotations:   mirroring a rotation about the XZ plane conjugates the
 *                  quaternion by a 180° y-rotation, i.e. (w,x,y,z) -> (w,-x,y,-z).
 *                  This makes each gaussian's covariance Σ' = M·Σ·Mᵀ (M=diag(1,-1,1)).
 *   - SH rest:     negate the basis functions that are odd in y (SH_REST_FLIP_Y),
 *                  so view-dependent colour matches the mirrored view direction.
 *   - bounds:      the center's y flips; the radius is unchanged.
 *
 * The transform is its own inverse, so callers can toggle it by re-applying.
 *
 * @param {ReturnType<typeof parsePly>} parsed
 * @returns {typeof parsed} the same object, mutated.
 */
export function mirrorYInPlace(parsed) {
    const { positions, rotations, shCoeffs, shDegree, count, bounds } = parsed;

    for (let i = 0; i < count; i++) {
        positions[i * 3 + 1] = -positions[i * 3 + 1];
        // (w,x,y,z) -> (w,-x,y,-z); qw sign (canonical qw>=0) is preserved.
        rotations[i * 4 + 1] = -rotations[i * 4 + 1];
        rotations[i * 4 + 3] = -rotations[i * 4 + 3];
    }

    if (shCoeffs) {
        const signs = shMirrorYSigns(shDegree);
        const shStride = signs.length * 3;
        for (let i = 0; i < count; i++) {
            const shBase = i * shStride;
            for (let k = 0; k < signs.length; k++) {
                if (signs[k] > 0) continue;
                shCoeffs[shBase + k * 3 + 0] = -shCoeffs[shBase + k * 3 + 0];
                shCoeffs[shBase + k * 3 + 1] = -shCoeffs[shBase + k * 3 + 1];
                shCoeffs[shBase + k * 3 + 2] = -shCoeffs[shBase + k * 3 + 2];
            }
        }
    }

    if (bounds) bounds.center[1] = -bounds.center[1];

    return parsed;
}
