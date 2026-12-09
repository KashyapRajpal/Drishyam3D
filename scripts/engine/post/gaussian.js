/**
 * @file JS references for the post-processing shaders' math (Gaussian weights,
 *       depth linearisation, circle of confusion). The WGSL mirrors these.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 */

/** Largest kernel radius in pixels; post-blur.wgsl's MAX_BLUR_RADIUS must match. */
export const MAX_BLUR_RADIUS = 32;

/**
 * Floats in the blur's uniform weight block: the one-sided kernel (w(|i|) for
 * i = 0..MAX_BLUR_RADIUS) packed into vec4 slots, as post-blur.wgsl's
 * `array<vec4<f32>, 9>`.
 */
export const BLUR_WEIGHT_FLOATS = Math.ceil((MAX_BLUR_RADIUS + 1) / 4) * 4;

/**
 * Normalised symmetric 1-D Gaussian kernel of length 2*radius+1.
 * sigma <= 0 or radius <= 0 yields the identity kernel [1], which the shader
 * short-circuits into an exact texel copy.
 */
export function gaussianWeights(sigma, radius) {
    const r = Math.min(MAX_BLUR_RADIUS, Math.max(0, Math.floor(radius)));
    if (!(sigma > 0) || r === 0) return [1];
    const weights = [];
    let sum = 0;
    for (let i = -r; i <= r; i++) {
        const w = Math.exp(-(i * i) / (2 * sigma * sigma));
        weights.push(w);
        sum += w;
    }
    return weights.map((w) => w / sum);
}

/**
 * Writes the one-sided half of gaussianWeights into `out`: out[k] = w(|i| = k) for
 * k = 0..radius, zero after. Symmetric kernels are read this way; the identity
 * kernel [1] writes out[0] = 1.
 * @param {Float32Array} out  at least BLUR_WEIGHT_FLOATS long
 * @returns {Float32Array} `out`
 */
export function gaussianHalfWeightsInto(out, sigma, radius) {
    const w = gaussianWeights(sigma, radius);
    const half = (w.length - 1) / 2;
    out.fill(0);
    for (let k = 0; k <= half; k++) out[k] = w[half + k];
    return out;
}

/**
 * View-space distance from a stored depth value.
 *
 * createPerspectiveMatrix (matrix.js) is the OpenGL form: clip z maps to NDC
 * [-1, 1], and WebGPU stores that NDC z unchanged (and clips z < 0). So the
 * stored value d inverts as 2nf / ((f + n) - d (f - n)): d = -1 -> near, d = 1 -> far.
 */
export function linearizeDepth(d, near, far) {
    return (2 * near * far) / ((far + near) - d * (far - near));
}

/**
 * Circle of confusion radius in pixels, 0 inside the in-focus band and growing
 * linearly (aperture pixels per unit of defocus) up to maxRadius.
 *
 * @param {number} distance       linear view distance
 * @param {number} focusDistance  distance that is perfectly sharp
 * @param {number} focusRange     half-width of the sharp band around it
 * @param {number} aperture       pixels of blur per unit of distance outside the band
 * @param {number} maxRadius      clamp, in pixels
 */
export function circleOfConfusion(distance, focusDistance, focusRange, aperture, maxRadius) {
    const defocus = Math.max(0, Math.abs(distance - focusDistance) - focusRange);
    return Math.min(maxRadius, defocus * aperture);
}
