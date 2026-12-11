/**
 * @file Separable Gaussian blur post-processing effect (two passes: H then V).
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 *
 * Math mirrors scripts/engine/post/gaussian.js (gaussianWeights).
 */
//! effect Gaussian Blur
//! passes 2
//! param radius int 4 0 32
//! param sigma float 2.0 0.0 16.0 0.1

// Must equal MAX_BLUR_RADIUS in scripts/engine/post/gaussian.js.
const MAX_BLUR_RADIUS : i32 = 32;

// One-sided kernel, 33 weights in 9 vec4 slots. Derived in JS (BLUR_DERIVED in
// effect-catalog.js) as gaussianWeights(sigma, radius), normalised over the full
// symmetric kernel; weight |i| = k is weights[k >> 2][k & 3].
alias HalfKernel = array<vec4<f32>, 9>;

struct Params {
    texel : vec4<f32>,   // (1/w, 1/h, passDirX, passDirY)
    clip : vec4<f32>,    // (near, far, width, height)
    radius : f32,
    sigma : f32,
    weights : HalfKernel,  // derived block, starts at byte 48
}

@group(0) @binding(0) var<uniform> params : Params;
@group(0) @binding(1) var srcTex : texture_2d<f32>;

@fragment
fn fs_main(@builtin(position) fragCoord : vec4<f32>) -> @location(0) vec4<f32> {
    let coords = vec2<i32>(i32(fragCoord.x), i32(fragCoord.y));
    let r = clamp(i32(params.radius + 0.5), 0, MAX_BLUR_RADIUS);
    // Identity must be an exact texel copy (no weight arithmetic touches it).
    if (r == 0 || params.sigma <= 0.0) {
        return textureLoad(srcTex, coords, 0);
    }
    let dir = vec2<i32>(i32(params.texel.z), i32(params.texel.w));
    let maxCoord = vec2<i32>(i32(params.clip.z), i32(params.clip.w)) - vec2<i32>(1, 1);

    var sum = vec4<f32>(0.0);
    var weightSum = 0.0;
    for (var i = -r; i <= r; i++) {
        let k = abs(i);
        let w = params.weights[k >> 2][k & 3];
        let c = clamp(coords + dir * i, vec2<i32>(0, 0), maxCoord);
        sum += textureLoad(srcTex, c, 0) * w;
        weightSum += w;
    }
    return sum / weightSum;
}
