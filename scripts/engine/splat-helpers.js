/**
 * @file GPU resource helpers for the Gaussian-splatting renderer.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 *
 * `packSplats` is pure (no GPU) and, with ply-loader.js, forms the data boundary
 * a future WASM module can replace. The create* helpers build the WebGPU buffers
 * and pipelines used by SplatRenderer.
 */

import { SH_REST_PER_CHANNEL, shMirrorYSigns } from './ply-loader.js';
import { composeWgsl } from './webgpu-helpers.js';
import { SPLAT_NORMAL_SLOTS, splatNormalInto } from './splat-relight.js';

// Floats per splat in the packed storage layout (64 bytes, std-friendly).
//   [0..2] position xyz, [3] normal x
//   [4..6] color rgb,    [7] opacity
//   [8..10] cov σxx,σxy,σxz, [11] normal y
//   [12..14] cov σyy,σyz,σzz, [15] normal z
// The normal (shortest scale axis, see splat-relight.js) rides in the former
// pad lanes; nothing but relightSplat() reads them.
export const SPLAT_FLOATS = 16;
export const SPLAT_STRIDE = SPLAT_FLOATS * 4; // bytes

// Non-DC SH lives in its own storage buffer, kept out of the 64-byte splat struct
// above so the depth sort (which only reads position) stays cache-friendly.
// Laid out as flat f32 — NOT array<vec3<f32>>, whose 16-byte alignment would
// waste 4 bytes per coefficient.

/** Non-DC SH coefficients per splat at a given degree (deg 3 = 15). */
export function shCoeffCount(degree) {
    return SH_REST_PER_CHANNEL[degree] ?? 0;
}

/** Bytes of non-DC SH per splat at a given degree (deg 3 = 15 coeffs x rgb x 4B = 180B). */
export function shBytesPerSplat(degree) {
    return shCoeffCount(degree) * 3 * 4;
}

/**
 * Highest SH degree whose buffer fits within the device's storage-binding limit.
 * Degree 3 at 180 B/splat exceeds the default 128 MB limit past ~745k splats, so
 * large scenes silently degrade rather than failing to load.
 *
 * @param {number} requestedDegree Degree actually present in the file.
 * @param {number} count Splat count.
 * @param {number} maxBindingSize `device.limits.maxStorageBufferBindingSize`.
 * @returns {number} Degree to use (<= requestedDegree).
 */
export function fitShDegree(requestedDegree, count, maxBindingSize) {
    let degree = requestedDegree;
    while (degree > 0 && count * shBytesPerSplat(degree) > maxBindingSize) {
        degree--;
    }
    return degree;
}

/**
 * Truncates coefficient-major SH data from `sourceDegree` down to `targetDegree`.
 * Returns the input untouched when the degrees already match.
 */
export function packShCoeffs(shCoeffs, count, sourceDegree, targetDegree) {
    if (!shCoeffs || targetDegree <= 0) return null;
    if (targetDegree === sourceDegree) return shCoeffs;

    const srcStride = SH_REST_PER_CHANNEL[sourceDegree] * 3;
    const dstStride = SH_REST_PER_CHANNEL[targetDegree] * 3;
    const out = new Float32Array(count * dstStride);
    for (let i = 0; i < count; i++) {
        // Lower degrees are a prefix of higher ones, so a straight copy suffices.
        // Plain element loop: no per-splat subarray allocation.
        const src = i * srcStride;
        const dst = i * dstStride;
        for (let k = 0; k < dstStride; k++) out[dst + k] = shCoeffs[src + k];
    }
    return out;
}

/**
 * Mirrors packed non-DC SH about the XZ plane (y -> -y), in place: negates the
 * basis functions that are odd in y (shMirrorYSigns), per coefficient rgb triple.
 * Same transform as mirrorYInPlace applies to the parsed cloud, on the packed
 * layout that createShStorageBuffer uploads.
 * @param {Float32Array} sh packed coefficient-major SH at `degree`
 * @param {number} count
 * @param {number} degree degree of `sh` (the packed/target degree)
 * @returns {Float32Array} `sh`, mutated
 */
export function mirrorShCoeffsY(sh, count, degree) {
    const signs = shMirrorYSigns(degree);
    const shStride = signs.length * 3;
    for (let i = 0; i < count; i++) {
        const shBase = i * shStride;
        for (let k = 0; k < signs.length; k++) {
            if (signs[k] > 0) continue;
            sh[shBase + k * 3 + 0] = -sh[shBase + k * 3 + 0];
            sh[shBase + k * 3 + 1] = -sh[shBase + k * 3 + 1];
            sh[shBase + k * 3 + 2] = -sh[shBase + k * 3 + 2];
        }
    }
    return sh;
}

/**
 * Storage buffer holding non-DC SH coefficients, read by the splat vertex shader.
 * When a scene has no usable SH a 16-byte placeholder is returned: the WGSL
 * binding always exists, and the shader guards on `shDegree == 0` before reading.
 * COPY_SRC lets the facade read the buffer back.
 */
export function createShStorageBuffer(device, shCoeffs) {
    const data = shCoeffs && shCoeffs.length > 0 ? shCoeffs : new Float32Array(4);
    const buffer = device.createBuffer({
        size: data.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });
    device.queue.writeBuffer(buffer, 0, data);
    return buffer;
}

/**
 * Packs parsed splats into a single interleaved Float32Array.
 * The 3D covariance Σ = R·S·Sᵀ·Rᵀ is precomputed here (upper triangle) so the
 * vertex shader only has to project it. R is the row-major rotation matrix of the
 * (w,x,y,z) quaternion (assumed normalized), expanded into locals so the loop
 * allocates nothing.
 * @param {{positions:Float32Array,colors:Float32Array,opacities:Float32Array,scales:Float32Array,rotations:Float32Array,count:number}} parsed
 * @returns {Float32Array}
 */
export function packSplats(parsed) {
    const { positions, colors, opacities, scales, rotations, count } = parsed;
    const out = new Float32Array(count * SPLAT_FLOATS);
    // The normal lanes are not contiguous (SPLAT_NORMAL_SLOTS), so splatNormalInto
    // writes here and the three values are copied to their slots.
    const normal = new Float64Array(3);

    for (let i = 0; i < count; i++) {
        const o = i * SPLAT_FLOATS;
        const qw = rotations[i * 4 + 0];
        const qx = rotations[i * 4 + 1];
        const qy = rotations[i * 4 + 2];
        const qz = rotations[i * 4 + 3];

        out[o + 0] = positions[i * 3 + 0];
        out[o + 1] = positions[i * 3 + 1];
        out[o + 2] = positions[i * 3 + 2];

        out[o + 4] = colors[i * 3 + 0];
        out[o + 5] = colors[i * 3 + 1];
        out[o + 6] = colors[i * 3 + 2];
        out[o + 7] = opacities[i];

        const sx2 = scales[i * 3 + 0] ** 2;
        const sy2 = scales[i * 3 + 1] ** 2;
        const sz2 = scales[i * 3 + 2] ** 2;

        // R (row-major r<row><col>), from the quaternion.
        const r00 = 1 - 2 * (qy * qy + qz * qz), r01 = 2 * (qx * qy - qw * qz), r02 = 2 * (qx * qz + qw * qy);
        const r10 = 2 * (qx * qy + qw * qz), r11 = 1 - 2 * (qx * qx + qz * qz), r12 = 2 * (qy * qz - qw * qx);
        const r20 = 2 * (qx * qz - qw * qy), r21 = 2 * (qy * qz + qw * qx), r22 = 1 - 2 * (qx * qx + qy * qy);

        // Σ[a][b] = Σ_k R[a][k]·R[b][k]·s[k]²
        out[o + 8]  = r00 * r00 * sx2 + r01 * r01 * sy2 + r02 * r02 * sz2; // σxx
        out[o + 9]  = r00 * r10 * sx2 + r01 * r11 * sy2 + r02 * r12 * sz2; // σxy
        out[o + 10] = r00 * r20 * sx2 + r01 * r21 * sy2 + r02 * r22 * sz2; // σxz
        out[o + 12] = r10 * r10 * sx2 + r11 * r11 * sy2 + r12 * r12 * sz2; // σyy
        out[o + 13] = r10 * r20 * sx2 + r11 * r21 * sy2 + r12 * r22 * sz2; // σyz
        out[o + 14] = r20 * r20 * sx2 + r21 * r21 * sy2 + r22 * r22 * sz2; // σzz

        splatNormalInto(normal, 0, qw, qx, qy, qz, scales[i * 3 + 0], scales[i * 3 + 1], scales[i * 3 + 2]);
        out[o + SPLAT_NORMAL_SLOTS[0]] = normal[0];
        out[o + SPLAT_NORMAL_SLOTS[1]] = normal[1];
        out[o + SPLAT_NORMAL_SLOTS[2]] = normal[2];
    }

    return out;
}

/**
 * Mirrors packed splats about the XZ plane (y -> -y), in place. Equivalent to
 * packSplats(mirrorYInPlace(cloud)) for the packed fields:
 *   - position y negated
 *   - covariance: Σ' = M·Σ·Mᵀ with M = diag(1,-1,1), so σxy and σyz are negated
 *     and σxx, σxz, σyy, σzz are unchanged
 *   - normal: n' = M·n (its y negated). This is exact when the normal comes from
 *     the x or z scale axis. When it comes from the y axis, splatNormal returns
 *     -M·n, so the mirrored normal is the negation of this result. The sign is
 *     arbitrary (shading faces the camera), so either way the rendered colour is
 *     the same.
 *   - colour and opacity: unchanged
 * @param {Float32Array} packed packed splats (SPLAT_FLOATS per splat), mutated
 * @param {number} count
 * @returns {Float32Array} `packed`
 */
export function mirrorPackedSplatsY(packed, count) {
    for (let i = 0; i < count; i++) {
        const o = i * SPLAT_FLOATS;
        packed[o + 1] = -packed[o + 1];
        packed[o + 9] = -packed[o + 9];
        packed[o + 13] = -packed[o + 13];
        packed[o + SPLAT_NORMAL_SLOTS[1]] = -packed[o + SPLAT_NORMAL_SLOTS[1]];
    }
    return packed;
}

/**
 * Splat centres of a packed array, as a tight xyz Float32Array (for rebuilding
 * the cull grid after a GPU-side flip).
 * @param {Float32Array} packed
 * @param {number} count
 * @returns {Float32Array} length count*3
 */
export function packedSplatCenters(packed, count) {
    const out = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
        const o = i * SPLAT_FLOATS;
        out[i * 3 + 0] = packed[o + 0];
        out[i * 3 + 1] = packed[o + 1];
        out[i * 3 + 2] = packed[o + 2];
    }
    return out;
}

/** Storage buffer holding the packed splats (read by the vertex + compute shaders). COPY_SRC lets the facade read it back. */
export function createSplatStorageBuffer(device, packed) {
    const buffer = device.createBuffer({
        size: packed.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });
    device.queue.writeBuffer(buffer, 0, packed);
    return buffer;
}

/**
 * Appends the shared colour snippets — the SH evaluator (splat-sh.wgsl) and the
 * relight shader (splat-relight.wgsl) — to a splat shader. WGSL has no
 * #include, so every colour-shading splat pass is composed through here: the
 * instanced and tile paths then share one source of truth for both.
 * @param {string} wgslSource shader that declares `shCoeffs`, `Splat`, and calls
 *                            evalSh() and relightSplat()
 * @param {string} shWgsl     splat-sh.wgsl
 * @param {string} relightWgsl splat-relight.wgsl
 */
export function withSplatSh(wgslSource, shWgsl, relightWgsl) {
    if (!shWgsl) throw new Error('splat-sh.wgsl source is required to build splat shaders.');
    if (!relightWgsl) throw new Error('splat-relight.wgsl source is required to build splat shaders.');
    return composeWgsl(wgslSource, shWgsl, relightWgsl);
}

/**
 * Render pipeline for full Gaussian splatting: instanced triangle-strip quads
 * with premultiplied alpha-over blending and no depth.
 */
export function createSplatRenderPipeline(device, wgslSource, format) {
    const module = device.createShaderModule({ code: wgslSource });
    const blend = {
        color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    };
    return device.createRenderPipeline({
        layout: 'auto',
        vertex: { module, entryPoint: 'vs_main' },
        fragment: { module, entryPoint: 'fs_main', targets: [{ format, blend }] },
        primitive: { topology: 'triangle-strip' },
    });
}

/** Debug pipeline: draws splat centers as points (no blend, no depth). */
export function createSplatDebugPipeline(device, wgslSource, format) {
    const module = device.createShaderModule({ code: wgslSource });
    return device.createRenderPipeline({
        layout: 'auto',
        vertex: { module, entryPoint: 'vs_debug_points' },
        fragment: { module, entryPoint: 'fs_debug_points', targets: [{ format }] },
        primitive: { topology: 'point-list' },
    });
}

/**
 * Compute pipeline for the depth-key pass (`compute_keys`) of the depth sort.
 * The sort passes themselves live in the ordering backends.
 * @returns {{ keys: GPUComputePipeline }}
 */
export function createSortPipelines(device, wgslSource) {
    const module = device.createShaderModule({ code: wgslSource });
    return {
        keys: device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'compute_keys' } }),
    };
}
