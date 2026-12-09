// Depth keys for the Gaussian splat sort (the radix sort lives in splat-radix-sort.wgsl).
//
// compute_keys: per splat, write a view-space depth key and seed indices[i]=i.
//   key = view-space z (negative in front). Sorting ASCENDING => most-negative
//   (farthest) first => correct back-to-front draw order. Padding entries get a
//   very large key so they sink past the real `count` (never drawn).
//
// This is the only entry point in this module. RadixSortBackend
// (ordering/radix-backend.js) runs it, then the radix passes sort the indices by
// these keys. The reduction's maskKeys hook may sink culled keys in between.

struct KeysParams {
    view   : mat4x4<f32>,
    count  : u32, // real splat count
    padded : u32, // power-of-two padded count
    _pad0  : u32,
    _pad1  : u32,
}

struct Splat {
    posPad       : vec4<f32>,
    colorOpacity : vec4<f32>,
    covA         : vec4<f32>,
    covB         : vec4<f32>,
}

@group(0) @binding(0) var<uniform>             kp      : KeysParams;
@group(0) @binding(1) var<storage, read>       splats  : array<Splat>;
@group(0) @binding(2) var<storage, read_write> keys    : array<f32>;
@group(0) @binding(3) var<storage, read_write> indices : array<u32>;

const FAR_KEY : f32 = 3.0e38;

@compute @workgroup_size(256)
fn compute_keys(@builtin(global_invocation_id) gid : vec3<u32>) {
    let i = gid.x;
    if (i >= kp.padded) {
        return;
    }
    indices[i] = i;
    if (i < kp.count) {
        let viewPos = kp.view * vec4<f32>(splats[i].posPad.xyz, 1.0);
        keys[i] = viewPos.z; // ascending sort => farthest (most negative) first
    } else {
        keys[i] = FAR_KEY;   // padding sinks to the end
    }
}
