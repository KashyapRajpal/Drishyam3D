/**
 * @file Approximate relighting for Gaussian splats — plain-JS reference.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 *
 * Any 3DGS capture can be relit approximately, with no special file format:
 * a trained gaussian is usually a flat disc lying on the surface it
 * reconstructs, so its shortest axis approximates the surface normal. The
 * normal is derived ONCE at load (`splatNormal`, called by packSplats in the
 * worker) and stored in the packed struct's three pad floats, so relighting
 * costs no extra buffer, no bind-group change and no per-frame CPU work.
 *
 * Shading is per splat, on the colour both renderers already evaluate from SH
 * (the "albedo" here — it still contains the capture's baked lighting):
 *
 *   lit = saturate(albedo × (ambient + radiance × max(0, n·l) × attenuation))
 *   out = mix(albedo, lit, amount)
 *
 * with one directional or point light (the same model and falloff as the
 * hybrid-shadow light, see light-model.js and hybrid-composite.wgsl).
 *
 * `shadeSplat` mirrors relightSplat() in assets/shaders/splat-relight.wgsl
 * line for line; the shared constants are asserted equal by
 * __tests__/splat-relight.test.js. Pure (no GPU), so it runs under Jest.
 */

import { DEFAULT_LIGHT, LIGHT_TYPE, mergeLight, nonNegative } from './light-model.js';

/** Floats of `struct SplatRelight` (48 bytes, 16-byte aligned). */
export const RELIGHT_PARAMS_FLOATS = 12;

/** `SplatRelight.view`: 0 = shaded colour, 1 = normals debug view. */
export const RELIGHT_VIEW = Object.freeze({ color: 0, normals: 1 });

// Point-light falloff 1/max(d², 1), as in hybrid-composite.wgsl: no blow-up
// when the light sits inside the cloud. Mirrors RELIGHT_MIN_DIST2.
export const RELIGHT_MIN_DIST2 = 1.0;

/**
 * Packed-splat float slots holding the normal: the pad lanes of posPad, covA
 * and covB (see packSplats in splat-helpers.js and splatNormal() in the WGSL).
 */
export const SPLAT_NORMAL_SLOTS = Object.freeze([3, 11, 15]);

export const DEFAULT_SPLAT_RELIGHT = Object.freeze({
    enabled: false,
    light: DEFAULT_LIGHT,
    ambient: 0.2,
    amount: 1,
});

/** Sanitising merge; `partial.light` is itself merged into the current light. */
export function mergeSplatRelight(current = DEFAULT_SPLAT_RELIGHT, partial = {}) {
    const next = { ...current, ...partial };
    const amount = Number(next.amount);
    return {
        enabled: !!next.enabled,
        light: mergeLight(current.light ?? DEFAULT_LIGHT, partial.light ?? {}),
        ambient: nonNegative(next.ambient, DEFAULT_SPLAT_RELIGHT.ambient),
        amount: Number.isFinite(amount) ? Math.min(1, Math.max(0, amount)) : DEFAULT_SPLAT_RELIGHT.amount,
    };
}

/**
 * Allocation-free splatNormal: writes the unit normal into `out[offset..offset+2]`
 * (a plain array or a Float32Array, e.g. the packed splat buffer itself).
 * This is the one implementation; splatNormal() delegates to it.
 * @param {ArrayLike<number>} out @param {number} offset
 * @param {number} qw @param {number} qx @param {number} qy @param {number} qz
 *        rotation quaternion (w,x,y,z), as stored by the loaders
 * @param {number} sx @param {number} sy @param {number} sz  per-axis scales
 */
export function splatNormalInto(out, offset, qw, qx, qy, qz, sx, sy, sz) {
    let axis = 0;
    if (Math.abs(sy) < Math.abs(sx)) axis = 1;
    if (Math.abs(sz) < Math.abs(axis === 0 ? sx : sy)) axis = 2;

    const len = Math.hypot(qw, qx, qy, qz) || 1;
    const w = qw / len, x = qx / len, y = qy / len, z = qz / len;
    // Column `axis` of the rotation matrix (same convention as quatToMat3 in
    // splat-helpers.js, so the normal is the covariance's own short axis).
    let nx, ny, nz;
    if (axis === 0) {
        nx = 1 - 2 * (y * y + z * z); ny = 2 * (x * y + w * z); nz = 2 * (x * z - w * y);
    } else if (axis === 1) {
        nx = 2 * (x * y - w * z); ny = 1 - 2 * (x * x + z * z); nz = 2 * (y * z + w * x);
    } else {
        nx = 2 * (x * z + w * y); ny = 2 * (y * z - w * x); nz = 1 - 2 * (x * x + y * y);
    }

    const nl = Math.hypot(nx, ny, nz) || 1;
    out[offset] = nx / nl;
    out[offset + 1] = ny / nl;
    out[offset + 2] = nz / nl;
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
export function splatNormal(qw, qx, qy, qz, sx, sy, sz) {
    const out = [0, 0, 0];
    splatNormalInto(out, 0, qw, qx, qy, qz, sx, sy, sz);
    return out;
}

/**
 * The SplatRelight uniform for a relight state. Disabled relight writes
 * amount 0, which the shader returns early on — the colour path is then
 * bit-identical to rendering without relight at all.
 * @param {ReturnType<typeof mergeSplatRelight>} relight
 * @param {{ showNormals?: boolean }} [opts] normals debug view
 */
export function relightUniform(relight, { showNormals = false } = {}) {
    const state = mergeSplatRelight(DEFAULT_SPLAT_RELIGHT, relight ?? {});
    const { light } = state;
    const point = light.type === 'point';
    let lightVec = point ? light.position : light.direction;
    // A zero direction has no meaning (and normalize() of it is NaN on the GPU).
    if (!point && Math.hypot(...lightVec) === 0) lightVec = [...DEFAULT_LIGHT.direction];
    return {
        lightVec: [...lightVec],
        lightType: LIGHT_TYPE[light.type],
        radiance: light.color.map((c) => c * light.intensity),
        amount: state.enabled ? state.amount : 0,
        ambient: state.ambient,
        view: showNormals ? RELIGHT_VIEW.normals : RELIGHT_VIEW.color,
    };
}

/**
 * Writes a relightUniform() into a params scratch at float offset `offset`
 * (must be a multiple of 4: the struct is 16-byte aligned).
 * @param {Float32Array} f32 @param {Uint32Array} u32 aliasing the same buffer
 */
export function writeRelightParams(f32, u32, offset, uniform) {
    f32.set(uniform.lightVec, offset);
    u32[offset + 3] = uniform.lightType;
    f32.set(uniform.radiance, offset + 4);
    f32[offset + 7] = uniform.amount;
    f32[offset + 8] = uniform.ambient;
    u32[offset + 9] = uniform.view;
    u32[offset + 10] = 0;
    u32[offset + 11] = 0;
}

const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const saturate = (v) => Math.min(1, Math.max(0, v));

/** `n` flipped, if needed, to face the camera at `camPos`. */
export function facingNormal(n, center, camPos) {
    const toCam = [camPos[0] - center[0], camPos[1] - center[1], camPos[2] - center[2]];
    return dot3(n, toCam) < 0 ? [-n[0], -n[1], -n[2]] : [...n];
}

/** Debug-view colour of a (unit) normal: each axis mapped from [-1, 1] to [0, 1]. */
export function normalColor(n) {
    return n.map((c) => c * 0.5 + 0.5);
}

/**
 * Reference for relightSplat() in splat-relight.wgsl.
 * @param {number[]} rgb     SH-evaluated colour (>= 0)
 * @param {number[]} normal  splatNormal() of the splat
 * @param {number[]} center  splat centre
 * @param {number[]} camPos  eye position
 * @param {ReturnType<typeof relightUniform>} u
 * @returns {number[]} rgb
 */
export function shadeSplat(rgb, normal, center, camPos, u) {
    if (u.view !== RELIGHT_VIEW.normals && u.amount <= 0) return [...rgb];
    const n = facingNormal(normal, center, camPos);
    if (u.view === RELIGHT_VIEW.normals) return normalColor(n);

    let l;
    let attenuation = 1;
    if (u.lightType === LIGHT_TYPE.point) {
        const toLight = [u.lightVec[0] - center[0], u.lightVec[1] - center[1], u.lightVec[2] - center[2]];
        const d2 = Math.max(dot3(toLight, toLight), 1e-4);
        const inv = 1 / Math.sqrt(d2);
        l = toLight.map((c) => c * inv);
        attenuation = 1 / Math.max(d2, RELIGHT_MIN_DIST2);
    } else {
        const len = Math.hypot(...u.lightVec);
        l = u.lightVec.map((c) => -c / len);
    }
    const diffuse = Math.max(dot3(n, l), 0) * attenuation;
    return rgb.map((c, i) => {
        const lit = saturate(c * (u.ambient + u.radiance[i] * diffuse));
        return c + (lit - c) * u.amount; // mix(c, lit, amount)
    });
}
