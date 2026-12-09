/**
 * @file Depth-of-field post-processing effect (single-pass CoC-scaled gather).
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 *
 * Needs the mesh renderer's depth buffer (splats write none), hence
 * `requires depth`. linearizeDepth / circleOfConfusion mirror
 * scripts/engine/post/gaussian.js.
 */
//! effect Depth of Field
//! requires depth
//! param focusDistance float 5.0 0.1 100.0 0.1
//! param focusRange float 1.0 0.0 50.0 0.1
//! param aperture float 4.0 0.0 50.0 0.1
//! param maxRadius int 8 1 16

// Gather taps per pixel (golden-angle spiral).
const TAPS : i32 = 32;
const GOLDEN_ANGLE : f32 = 2.39996323;

struct Params {
    texel : vec4<f32>,   // (1/w, 1/h, passDirX, passDirY)
    clip : vec4<f32>,    // (near, far, width, height)
    focusDistance : f32,
    focusRange : f32,
    aperture : f32,
    maxRadius : f32,
}

@group(0) @binding(0) var<uniform> params : Params;
@group(0) @binding(1) var srcTex : texture_2d<f32>;
@group(0) @binding(2) var depthTex : texture_depth_2d;

// Stored depth is the perspective matrix's NDC z (OpenGL form, see matrix.js).
fn linearizeDepth(d : f32) -> f32 {
    let n = params.clip.x;
    let f = params.clip.y;
    return (2.0 * n * f) / ((f + n) - d * (f - n));
}

fn circleOfConfusion(distance : f32) -> f32 {
    let defocus = max(0.0, abs(distance - params.focusDistance) - params.focusRange);
    return min(params.maxRadius, defocus * params.aperture);
}

fn cocAt(coords : vec2<i32>) -> f32 {
    let d = textureLoad(depthTex, coords, 0);
    // Background (cleared depth = 1) is far away, so it blurs like any far surface.
    return circleOfConfusion(linearizeDepth(d));
}

@fragment
fn fs_main(@builtin(position) fragCoord : vec4<f32>) -> @location(0) vec4<f32> {
    let coords = vec2<i32>(i32(fragCoord.x), i32(fragCoord.y));
    let maxCoord = vec2<i32>(i32(params.clip.z), i32(params.clip.w)) - vec2<i32>(1, 1);
    let center = textureLoad(srcTex, coords, 0);
    let coc = cocAt(coords);
    if (coc < 0.5) {
        return center;
    }

    var sum = center;
    var weightSum = 1.0;
    for (var i = 1; i < TAPS; i++) {
        let t = f32(i) / f32(TAPS);
        let radius = sqrt(t) * coc;
        let angle = f32(i) * GOLDEN_ANGLE;
        let offset = vec2<i32>(vec2<f32>(cos(angle), sin(angle)) * radius);
        let c = clamp(coords + offset, vec2<i32>(0, 0), maxCoord);
        // A tap only contributes if its own blur disc reaches this pixel, so a
        // sharp in-focus foreground edge does not smear into the blurred region.
        let reach = cocAt(c);
        let w = select(0.0, 1.0, reach >= radius);
        sum += textureLoad(srcTex, c, 0) * w;
        weightSum += w;
    }
    return sum / weightSum;
}
