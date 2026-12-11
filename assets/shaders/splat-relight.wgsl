// Approximate splat relighting, shared by both splat renderers (WebGPU backend).
//
// Appended — like splat-sh.wgsl — to the instanced splat.wgsl and the tile
// preprocess pass so the two cannot diverge (see withSplatSh() in
// splat-helpers.js). The including shader must declare the packed splat as
//
//   struct Splat { posPad, colorOpacity, covA, covB : vec4<f32> }
//
// whose three pad lanes (posPad.w, covA.w, covB.w) hold the per-splat normal
// written once at load by packSplats(): the shortest scale axis, which for the
// flat discs a trained capture is made of approximates the surface normal.
//
// Mirrored line for line by shadeSplat() in scripts/engine/splat-relight.js;
// the constants below are asserted equal by __tests__/splat-relight.test.js.

const RELIGHT_LIGHT_POINT : u32 = 1u;   // LIGHT_TYPE.point in light-model.js
const RELIGHT_VIEW_NORMALS : u32 = 1u;  // RELIGHT_VIEW.normals
// Point falloff 1/max(d², 1), as in hybrid-composite.wgsl, so a light placed
// inside the cloud does not blow out the splats next to it.
const RELIGHT_MIN_DIST2 : f32 = 1.0;

// 48 bytes; written by writeRelightParams() at a 16-byte aligned offset.
struct SplatRelight {
    lightVec  : vec3<f32>, // directional: travel direction; point: position
    lightType : u32,       // 0 directional, 1 point
    radiance  : vec3<f32>, // colour × intensity
    amount    : f32,       // 0 = original colour (relight off), 1 = fully relit
    ambient   : f32,
    view      : u32,       // 0 shaded colour, 1 normals debug view
    _pad0     : u32,
    _pad1     : u32,
}

fn splatNormal(s : Splat) -> vec3<f32> {
    return vec3<f32>(s.posPad.w, s.covA.w, s.covB.w);
}

/// A disc has no inherent front: shade the side the camera sees.
fn facingNormal(n : vec3<f32>, center : vec3<f32>, camPos : vec3<f32>) -> vec3<f32> {
    return select(n, -n, dot(n, camPos - center) < 0.0);
}

/// `rgb` is the SH-evaluated colour; returns it unchanged (bit-exact) when
/// relight is off, so the default image does not move.
fn relightSplat(rgb : vec3<f32>, s : Splat, camPos : vec3<f32>, r : SplatRelight) -> vec3<f32> {
    if (r.view != RELIGHT_VIEW_NORMALS && r.amount <= 0.0) {
        return rgb;
    }
    let center = s.posPad.xyz;
    let n = facingNormal(splatNormal(s), center, camPos);
    if (r.view == RELIGHT_VIEW_NORMALS) {
        return n * 0.5 + vec3<f32>(0.5);
    }

    var l = normalize(-r.lightVec);
    var attenuation = 1.0;
    if (r.lightType == RELIGHT_LIGHT_POINT) {
        let toLight = r.lightVec - center;
        let d2 = max(dot(toLight, toLight), 1e-4);
        l = toLight * inverseSqrt(d2);
        attenuation = 1.0 / max(d2, RELIGHT_MIN_DIST2);
    }
    let diffuse = max(dot(n, l), 0.0) * attenuation;
    // Saturated per splat: the instanced path clamps at its 8-bit target anyway,
    // so clamping here keeps the tile renderer (f32 accumulation) matching it.
    let lit = clamp(rgb * (vec3<f32>(r.ambient) + r.radiance * diffuse), vec3<f32>(0.0), vec3<f32>(1.0));
    return mix(rgb, lit, r.amount);
}
