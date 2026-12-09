// Shared spherical-harmonics evaluation for Gaussian splats (WebGPU backend).
//
// Appended to every splat shader that shades colour (the instanced splat.wgsl
// and the tile preprocess pass) so the two render paths cannot diverge. The
// including shader must declare the non-DC coefficient buffer as:
//
//   var<storage, read> shCoeffs : array<f32>;
//
// Coefficients are coefficient-major rgb triples, flat f32 rather than
// array<vec3<f32>>, whose 16-byte alignment would waste 4 bytes per coefficient.

// Real-SH basis constants for degrees 1-3.
const SH_C1 : f32 = 0.4886025119029199;
const SH_C2 = array<f32, 5>(
     1.0925484305920792, -1.0925484305920792,  0.31539156525252005,
    -1.0925484305920792,  0.5462742152960396,
);
const SH_C3 = array<f32, 7>(
    -0.5900435899266435,  2.890611442640554,  -0.4570457994644658,
     0.3731763325901154, -0.4570457994644658,  1.445305721320277,
    -0.5900435899266435,
);

fn shCoeff(base : u32, k : u32) -> vec3<f32> {
    let o = base + k * 3u;
    return vec3<f32>(shCoeffs[o], shCoeffs[o + 1u], shCoeffs[o + 2u]);
}

/// View-dependent colour offset added to the DC term. `dir` must be normalized.
/// `shStride` is the coefficients stored per splat — fixed by the loaded scene,
/// NOT `shDegree`: clamping the displayed degree must not shift where each
/// splat's coefficients start, or reads go out of alignment.
fn evalSh(splatIndex : u32, shStride : u32, shDegree : u32, dir : vec3<f32>) -> vec3<f32> {
    if (shDegree == 0u) {
        return vec3<f32>(0.0);
    }
    let base = splatIndex * shStride * 3u;
    let x = dir.x;
    let y = dir.y;
    let z = dir.z;

    var result = SH_C1 * (-y * shCoeff(base, 0u) + z * shCoeff(base, 1u) - x * shCoeff(base, 2u));

    if (shDegree >= 2u) {
        let xx = x * x; let yy = y * y; let zz = z * z;
        let xy = x * y; let yz = y * z; let xz = x * z;
        result += SH_C2[0] * xy * shCoeff(base, 3u)
                + SH_C2[1] * yz * shCoeff(base, 4u)
                + SH_C2[2] * (2.0 * zz - xx - yy) * shCoeff(base, 5u)
                + SH_C2[3] * xz * shCoeff(base, 6u)
                + SH_C2[4] * (xx - yy) * shCoeff(base, 7u);

        if (shDegree >= 3u) {
            result += SH_C3[0] * y * (3.0 * xx - yy) * shCoeff(base, 8u)
                    + SH_C3[1] * xy * z * shCoeff(base, 9u)
                    + SH_C3[2] * y * (4.0 * zz - xx - yy) * shCoeff(base, 10u)
                    + SH_C3[3] * z * (2.0 * zz - 3.0 * xx - 3.0 * yy) * shCoeff(base, 11u)
                    + SH_C3[4] * x * (4.0 * zz - xx - yy) * shCoeff(base, 12u)
                    + SH_C3[5] * z * (xx - yy) * shCoeff(base, 13u)
                    + SH_C3[6] * x * (xx - 3.0 * yy) * shCoeff(base, 14u);
        }
    }
    return result;
}
