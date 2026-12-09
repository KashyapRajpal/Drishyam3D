/**
 * @file Pure parser for Niantic `.spz` Gaussian-splat files (gzip container, v1-v3).
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 *
 * Layout and quantization follow https://github.com/nianticlabs/spz
 * (src/cc/load-spz.cc, legacy gzip path): a 16-byte header followed by
 * struct-of-arrays blocks in the order positions, alphas, colors, scales,
 * rotations, SH. The output is the SAME parsed-cloud shape as `parsePly`
 * (activations applied, wxyz rotations, coefficient-major SH rest, RDF frame),
 * so the pipeline, flip, normalize and packing code downstream is untouched.
 *
 * No `import.meta` and no GPU dependency, so Jest can import it.
 */

import { SH_C0, SH_REST_PER_CHANNEL } from './ply-loader.js';

/** "NGSP" little-endian, the first u32 of the decompressed stream. */
export const SPZ_MAGIC = 0x5053474e;
export const SPZ_MIN_VERSION = 1;
export const SPZ_MAX_VERSION = 3;
const HEADER_BYTES = 16;

// Fixed by the format: DC colour is stored as (f_dc * COLOR_SCALE + 0.5) * 255.
const COLOR_SCALE = 0.15;
// SH coefficients per colour channel, by degree 0..4 (degree 4 is read but not rendered).
const SH_DIM = [0, 3, 8, 15, 24];

/**
 * Sign applied per non-DC SH coefficient (index within a channel) when flipping
 * y AND z, i.e. the reference's flipSh table for RUB <-> RDF (x=+1, y=-1, z=-1).
 * Indices 0,1,3,6,8,10,11,13 are negated; the rest are even under this rotation.
 */
const SH_RUB_TO_RDF_SIGN = [-1, -1, 1, -1, 1, 1, -1, 1, -1, 1, -1, -1, 1, -1, 1];

/** True when the bytes start with the gzip magic (0x1f 0x8b) — how .spz v1-v3 files begin. */
export function isGzip(bytes) {
    return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/** True when the bytes start with a raw (non-gzip) "NGSP" magic, i.e. the v4 zstd container. */
export function isRawSpz(bytes) {
    return bytes.length >= 4 && (bytes[0] | (bytes[1] << 8) | (bytes[2] << 16) | (bytes[3] << 24)) === SPZ_MAGIC;
}

/**
 * Format sniff used by the pipeline: gzip or raw NGSP => spz. A gzip stream is
 * never a valid .ply (which starts with "ply"), so the check is unambiguous.
 * @param {Uint8Array|ArrayBuffer} data
 */
export function isSpz(data) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    return isGzip(bytes) || isRawSpz(bytes);
}

/**
 * Gunzips via the platform DecompressionStream (browsers, workers, Node 18+).
 * @param {ArrayBuffer} arrayBuffer
 * @returns {Promise<ArrayBuffer>}
 */
export async function decompressGzip(arrayBuffer) {
    if (typeof DecompressionStream === 'undefined') {
        throw new Error('This environment lacks DecompressionStream; cannot read .spz files.');
    }
    const stream = new Blob([arrayBuffer]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Response(stream).arrayBuffer();
}

function halfToFloat(h) {
    const s = (h & 0x8000) ? -1 : 1;
    const e = (h >> 10) & 0x1f;
    const f = h & 0x3ff;
    if (e === 0) return s * Math.pow(2, -14) * (f / 1024);
    if (e === 31) return f ? NaN : s * Infinity;
    return s * Math.pow(2, e - 15) * (1 + f / 1024);
}

/**
 * Parses a DECOMPRESSED .spz stream (synchronous and pure for testability).
 * @param {ArrayBuffer} arrayBuffer
 * @returns {{
 *   positions: Float32Array, colors: Float32Array, opacities: Float32Array,
 *   scales: Float32Array, rotations: Float32Array, count: number,
 *   shCoeffs: Float32Array|null, shDegree: number,
 *   bounds: { center: [number,number,number], radius: number } | null
 * }}
 */
export function parseSpz(arrayBuffer) {
    if (arrayBuffer.byteLength < HEADER_BYTES) {
        throw new Error('Invalid SPZ: file shorter than the 16-byte header.');
    }
    const view = new DataView(arrayBuffer);
    const bytes = new Uint8Array(arrayBuffer);
    if (view.getUint32(0, true) !== SPZ_MAGIC) {
        throw new Error('Invalid SPZ: bad magic (expected "NGSP").');
    }
    const version = view.getUint32(4, true);
    if (version < SPZ_MIN_VERSION || version > SPZ_MAX_VERSION) {
        // v4 is a zstd multi-stream container with a different header; not implemented.
        throw new Error(`Unsupported SPZ version ${version} (supported: ${SPZ_MIN_VERSION}-${SPZ_MAX_VERSION}).`);
    }
    const count = view.getUint32(8, true);
    const srcDegree = view.getUint8(12);
    const fractionalBits = view.getUint8(13);
    if (srcDegree > 4) throw new Error(`Invalid SPZ: SH degree ${srcDegree} out of range.`);

    const float16Pos = version === 1;
    const smallestThree = version >= 3;
    const posBytes = float16Pos ? 6 : 9;
    const rotBytes = smallestThree ? 4 : 3;
    const srcShPerChannel = SH_DIM[srcDegree];

    const posOff = HEADER_BYTES;
    const alphaOff = posOff + count * posBytes;
    const colorOff = alphaOff + count;
    const scaleOff = colorOff + count * 3;
    const rotOff = scaleOff + count * 3;
    const shOff = rotOff + count * rotBytes;
    const end = shOff + count * srcShPerChannel * 3;
    // Trailing bytes (extensions) are tolerated; missing bytes are not.
    if (end > arrayBuffer.byteLength) {
        throw new Error('Invalid SPZ: data shorter than the header declares (truncated file).');
    }

    // Only degrees <= 3 are rendered (same cap as parsePly); degree-4 bytes are skipped.
    const shDegree = Math.min(srcDegree, 3);
    const shPerChannel = SH_REST_PER_CHANNEL[shDegree];
    const shStride = shPerChannel * 3;
    const shCoeffs = shPerChannel > 0 ? new Float32Array(count * shStride) : null;

    const positions = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);
    const opacities = new Float32Array(count);
    const scales = new Float32Array(count * 3);
    const rotations = new Float32Array(count * 4);

    const posScale = 1 / (1 << fractionalBits);
    const sqrtHalf = Math.SQRT1_2;
    let cx = 0, cy = 0, cz = 0;

    for (let i = 0; i < count; i++) {
        // --- Position (RUB -> RDF: negate y and z, matching the reference's flipP {1,-1,-1}) ---
        for (let a = 0; a < 3; a++) {
            let v;
            if (float16Pos) {
                v = halfToFloat(view.getUint16(posOff + i * 6 + a * 2, true));
            } else {
                const o = posOff + i * 9 + a * 3;
                let fixed = bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16);
                if (fixed & 0x800000) fixed |= 0xff000000; // sign-extend 24 -> 32 bits
                v = fixed * posScale;
            }
            positions[i * 3 + a] = a === 0 ? v : -v;
        }
        cx += positions[i * 3]; cy += positions[i * 3 + 1]; cz += positions[i * 3 + 2];

        // --- Alpha: stored as sigmoid(a)*255, and parsePly output is already post-sigmoid ---
        opacities[i] = bytes[alphaOff + i] / 255;

        // --- DC colour: ((b/255) - 0.5) / 0.15 recovers f_dc; then the same 0.5 + SH_C0*f_dc as parsePly ---
        for (let c = 0; c < 3; c++) {
            const fdc = (bytes[colorOff + i * 3 + c] / 255 - 0.5) / COLOR_SCALE;
            colors[i * 3 + c] = 0.5 + SH_C0 * fdc;
        }

        // --- Scale: log-encoded (b/16 - 10); parsePly output is exp'd (linear) ---
        for (let a = 0; a < 3; a++) {
            scales[i * 3 + a] = Math.exp(bytes[scaleOff + i * 3 + a] / 16 - 10);
        }

        // --- Rotation: decode to (x,y,z,w) ---
        let qx, qy, qz, qw;
        const ro = rotOff + i * rotBytes;
        if (!smallestThree) {
            // v1/v2: x,y,z as bytes around 127.5; w reconstructed non-negative.
            qx = bytes[ro] / 127.5 - 1;
            qy = bytes[ro + 1] / 127.5 - 1;
            qz = bytes[ro + 2] / 127.5 - 1;
            qw = Math.sqrt(Math.max(0, 1 - (qx * qx + qy * qy + qz * qz)));
        } else {
            // v3: u32 LE; top 2 bits = index of the dropped (largest) component, then
            // three 10-bit fields (sign bit 9, magnitude 9 bits scaled by sqrt(1/2)/511),
            // consumed from the highest remaining component index down to 0.
            let comp = view.getUint32(ro, true);
            const largest = comp >>> 30;
            const q = [0, 0, 0, 0];
            let sumSq = 0;
            for (let k = 3; k >= 0; k--) {
                if (k === largest) continue;
                const mag = comp & 511;
                const neg = (comp >>> 9) & 1;
                comp >>>= 10;
                const v = sqrtHalf * (mag / 511);
                q[k] = neg ? -v : v;
                sumSq += v * v;
            }
            q[largest] = Math.sqrt(Math.max(0, 1 - sumSq));
            [qx, qy, qz, qw] = q;
        }
        // RUB -> RDF is a 180 degree rotation about x, so the quaternion's (y,z) parts
        // flip (flipQ {y*z, x*z, x*y} = {1,-1,-1}); w and x are unchanged.
        qy = -qy;
        qz = -qz;
        const len = Math.hypot(qw, qx, qy, qz) || 1;
        qw /= len; qx /= len; qy /= len; qz /= len;
        if (qw < 0) { qw = -qw; qx = -qx; qy = -qy; qz = -qz; }
        rotations[i * 4] = qw;
        rotations[i * 4 + 1] = qx;
        rotations[i * 4 + 2] = qy;
        rotations[i * 4 + 3] = qz;

        // --- SH rest: u8 -> (b-128)/128, coefficient-major with rgb innermost (same as shCoeffs) ---
        if (shCoeffs) {
            const src = shOff + i * srcShPerChannel * 3;
            const dst = i * shStride;
            for (let k = 0; k < shPerChannel; k++) {
                const sign = SH_RUB_TO_RDF_SIGN[k];
                for (let c = 0; c < 3; c++) {
                    shCoeffs[dst + k * 3 + c] = sign * ((bytes[src + k * 3 + c] - 128) / 128);
                }
            }
        }
    }

    let bounds = null;
    if (count > 0) {
        const center = [cx / count, cy / count, cz / count];
        let radius = 0;
        for (let i = 0; i < count; i++) {
            const d = Math.hypot(
                positions[i * 3] - center[0],
                positions[i * 3 + 1] - center[1],
                positions[i * 3 + 2] - center[2],
            );
            if (d > radius) radius = d;
        }
        bounds = { center, radius };
    }

    return { positions, colors, opacities, scales, rotations, count, shCoeffs, shDegree, bounds };
}

/**
 * Decompress (when gzip) + parse. A raw "NGSP" stream is passed straight to
 * parseSpz so v4 files fail with the clear unsupported-version error.
 * @param {ArrayBuffer} arrayBuffer
 */
export async function loadSpzCloud(arrayBuffer) {
    const head = new Uint8Array(arrayBuffer, 0, Math.min(4, arrayBuffer.byteLength));
    const raw = isGzip(head) ? await decompressGzip(arrayBuffer) : arrayBuffer;
    return parseSpz(raw);
}
