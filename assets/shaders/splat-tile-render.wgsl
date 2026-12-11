/**
 * @file Compute tile renderer for Gaussian splats (WebGPU backend).
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 *
 * Requires splat-sh.wgsl (evalSh) and splat-relight.wgsl (relightSplat) appended —
 * see withSplatSh() in splat-helpers.js. The splat pads hold the normal.
 *
 * Per frame (Kerbl et al. 2023), each entry point one dispatch:
 *
 *   cs_preprocess    per splat: project, footprint, SH colour → Projected;
 *                    number of tiles touched → offsets[]
 *   cs_scan_local    per 256 splats: exclusive scan of offsets[], block sums
 *   cs_scan_blocks   one workgroup: scan the block sums, then finalise — the
 *                    list total, the radix sort's per-pass params and the
 *                    indirect dispatch sizes, all written on the GPU so the CPU
 *                    never waits on a readback mid-frame
 *   cs_scan_add      per 256 splats: add block bases → global write offsets
 *   cs_duplicate     per splat: one (tile | depth) key + splat index per tile touched
 *   cs_fill_padding  sink keys in [total, padded) past every real tile
 *   (radix sort — splat-radix-sort.wgsl histogram/scan_hist/scatter, 4 passes)
 *   cs_tile_ranges   per sorted entry: mark where each tile's run starts / ends
 *   cs_composite     one 16×16 workgroup per tile: its own range, front-to-back,
 *                    shared-memory batches, early exit once the tile saturates
 *
 * The key/value math is mirrored and unit-tested in scripts/engine/tile-binning.js.
 *
 * Debug mode 1 (tile density) replaces the image with a heatmap of each tile's
 * list length and records those counts in `tileCounts` for the stats overlay.
 * Debug mode 2 (normals) is handled in cs_preprocess via relight.view and
 * composites like a normal image.
 *
 * The footprint deliberately reproduces splat.wgsl's quad maths (same low-pass,
 * eigen-axis clamp, [-2,2] corner range and -dot(local,local) falloff) so the
 * two renderers agree pixel-for-pixel up to blend quantisation — the instanced
 * path is the visual oracle for this one.
 */

struct TileParams {
    proj      : mat4x4<f32>,
    view      : mat4x4<f32>,
    viewport  : vec2<f32>,
    shStride  : u32, // coefficients stored per splat (buffer stride, NOT shDegree)
    shDegree  : u32, // degrees to evaluate; 0 = DC only
    camPos    : vec3<f32>,
    count     : u32,
    tilesX    : u32,
    tilesY    : u32,
    debugMode : u32, // 0 = image, 1 = tile density heatmap, 2 = normals (image path)
    depthBits : u32, // low key bits holding depth; tile id takes the rest
    capacity  : u32, // key-list entries per ping-pong half (multiple of LIST_BLOCK)
    relight   : SplatRelight, // splat-relight.wgsl; 16-byte aligned, offset 192
}

struct Splat {
    posPad       : vec4<f32>, // xyz + normal.x
    colorOpacity : vec4<f32>,
    covA         : vec4<f32>, // σxx, σxy, σxz + normal.y
    covB         : vec4<f32>, // σyy, σyz, σzz + normal.z
}

// Screen-space splat, 48 bytes. `cutoff2 <= 0` marks a culled splat.
//
// For a pixel offset d = (dx, dy) from `center`, the squared quad-local radius
// splat.wgsl evaluates (-dot(local, local)) is the conic form
//   r²(d) = A·dx² + 2B·dx·dy + C·dy²,   (A, B, C) = conic.xyz
// and the pixel contributes only while r² ≤ cutoff2: the |local| ≤ 2 quad edge
// or the r² where opacity·exp(-r²) falls below the 1/255 alpha cut, whichever
// is smaller. Binning uses the same cutoff, so a tile is listed only if some
// pixel centre in it can contribute.
struct Projected {
    center  : vec2<f32>, // pixels, y down
    cutoff2 : f32,       // squared local radius past which alpha < MIN_ALPHA
    depth   : f32,       // view-space distance, > 0 in front of the camera
    conic   : vec4<f32>, // (A, B, C, unused)
    color   : vec4<f32>, // rgb (SH-shaded, ≥ 0) + opacity
}

// Bindings are unique across entry points; with layout 'auto' each pipeline's
// bind group holds only the ones its entry point touches.
@group(0) @binding(0)  var<uniform> params : TileParams;
@group(0) @binding(1)  var<storage, read> splats : array<Splat>;
@group(0) @binding(2)  var<storage, read> shCoeffs : array<f32>;
@group(0) @binding(3)  var<storage, read_write> projected : array<Projected>;
@group(0) @binding(4)  var<storage, read> projectedIn : array<Projected>;
@group(0) @binding(5)  var<storage, read> sortedValues : array<u32>;  // splat index per sorted entry
@group(0) @binding(6)  var outTex : texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(7)  var<storage, read_write> tileCounts : array<u32>; // density mode only
@group(0) @binding(8)  var<storage, read_write> offsets : array<u32>;    // tiles touched → write offset
@group(0) @binding(9)  var<storage, read_write> blockSums : array<u32>;
// [0] total entries written (clamped to capacity), [1] entries needed, [2] overflowed
@group(0) @binding(10) var<storage, read_write> counters : array<u32>;
@group(0) @binding(11) var<storage, read_write> radixParams : array<u32>; // 4 × 256-byte RadixParams slices
@group(0) @binding(12) var<storage, read_write> dispatchArgs : array<u32>;
@group(0) @binding(13) var<storage, read_write> keysOut : array<u32>;
@group(0) @binding(14) var<storage, read_write> valuesOut : array<u32>;
@group(0) @binding(15) var<storage, read> sortedKeys : array<u32>;
@group(0) @binding(16) var<storage, read_write> tileRanges : array<u32>;  // [start, end) per tile
@group(0) @binding(17) var<storage, read> tileRangesIn : array<u32>;

const TILE : u32 = 16u;
const TILE_PIXELS : u32 = 256u;  // TILE * TILE — one splat loaded per invocation per batch
const SCAN_BLOCK : u32 = 256u;   // splats per cs_scan_local workgroup
const LIST_BLOCK : u32 = 4096u;  // radix BLOCK; padded list length is a multiple of it
const RADIX_PASSES : u32 = 4u;
const RADIX_PARAMS_STRIDE : u32 = 64u; // u32s per 256-byte uniform slice
const MIN_ALPHA : f32 = 0.00392; // 1/255, same cut as splat.wgsl
const CUTOFF_MARGIN : f32 = 0.01; // r² slack so rounding never drops a contributing tile
const T_EPSILON : f32 = 0.0001;  // transmittance below this is visually opaque
const DEBUG_TILE_DENSITY : u32 = 1u;
// Heatmap spans 0 … 2^16 overlapping splats on a log2 scale. Must match
// DENSITY_LOG2_MAX in scripts/engine/tile-density.js (the UI legend).
const DENSITY_LOG2_MAX : f32 = 16.0;

/// Turbo colormap (Mikhailov 2019, polynomial fit). Mirrored by turbo() in
/// scripts/engine/tile-density.js so the legend matches the heatmap.
fn turbo(t : f32) -> vec3<f32> {
    let x = clamp(t, 0.0, 1.0);
    let v4 = vec4<f32>(1.0, x, x * x, x * x * x);
    let v2 = v4.zw * v4.z;
    return clamp(vec3<f32>(
        dot(v4, vec4<f32>(0.13572138, 4.61539260, -42.66032258, 132.13108234)) + dot(v2, vec2<f32>(-152.94239396, 59.28637943)),
        dot(v4, vec4<f32>(0.09140261, 2.19418839, 4.84296658, -14.18503333)) + dot(v2, vec2<f32>(4.27729857, 2.82956604)),
        dot(v4, vec4<f32>(0.10667330, 12.64194608, -60.58204836, 110.36276771)) + dot(v2, vec2<f32>(-89.90310912, 27.34824973)),
    ), vec3<f32>(0.0), vec3<f32>(1.0));
}

fn densityColor(count : u32) -> vec3<f32> {
    if (count == 0u) {
        return vec3<f32>(0.0); // empty tiles stay black so coverage reads at a glance
    }
    return turbo(log2(f32(count) + 1.0) / DENSITY_LOG2_MAX);
}

fn culled() -> Projected {
    var p : Projected;
    p.cutoff2 = 0.0;
    return p;
}

// ---------------------------------------------------------------------------
// Footprint ↔ tile tests. Mirrored in tile-binning.js. Preprocess (count) and
// duplicate (emit) call exactly these on exactly the stored Projected values,
// so their per-tile decisions — and therefore offsets and writes — agree.
// ---------------------------------------------------------------------------

/// r²(d) for the splat's conic.
fn conicForm(q : vec3<f32>, d : vec2<f32>) -> f32 {
    return q.x * d.x * d.x + 2.0 * q.y * d.x * d.y + q.z * d.y * d.y;
}

/// Half-size of the axis-aligned box around { d : r²(d) ≤ cutoff2 }.
fn footprintExtent(p : Projected) -> vec2<f32> {
    let q = p.conic.xyz;
    let det = q.x * q.z - q.y * q.y;
    return sqrt(p.cutoff2 * vec2<f32>(q.z, q.x) / det);
}

/// Tiles the footprint's box covers: half-open [xy, zw), clamped to the grid.
fn footprintRect(p : Projected) -> vec4<i32> {
    let ext = footprintExtent(p);
    let lo = max(vec2<i32>(floor((p.center - ext) / f32(TILE))), vec2<i32>(0));
    let hi = min(
        vec2<i32>(floor((p.center + ext) / f32(TILE))) + vec2<i32>(1),
        vec2<i32>(i32(params.tilesX), i32(params.tilesY)),
    );
    return vec4<i32>(lo, hi);
}

/// min over t ∈ [0, 1] of r²(a + t·(b − a)) — the conic is convex, so this is
/// the closed-form clamp of the unconstrained minimum.
fn segmentMin(q : vec3<f32>, a : vec2<f32>, b : vec2<f32>) -> f32 {
    let e = b - a;
    let ee = conicForm(q, e);
    let ae = q.x * a.x * e.x + q.y * (a.x * e.y + a.y * e.x) + q.z * a.y * e.y;
    let t = clamp(-ae / max(ee, 1e-20), 0.0, 1.0);
    return conicForm(q, a + t * e);
}

/// Exact test: can any pixel centre in tile (tx, ty) fall inside the footprint?
/// The centres span [16t + 0.5, 16t + 15.5]; the conic's minimum over that box
/// is 0 if the splat centre is inside, else lies on one of its four edges.
/// Thin, tilted splats pass this for far fewer tiles than their bounding box.
fn tileOverlaps(p : Projected, tx : i32, ty : i32) -> bool {
    let lo = vec2<f32>(f32(tx), f32(ty)) * f32(TILE) + vec2<f32>(0.5) - p.center;
    let hi = lo + vec2<f32>(f32(TILE) - 1.0);
    if (lo.x <= 0.0 && hi.x >= 0.0 && lo.y <= 0.0 && hi.y >= 0.0) {
        return true;
    }
    let q = p.conic.xyz;
    let m = min(
        min(segmentMin(q, lo, vec2<f32>(hi.x, lo.y)), segmentMin(q, vec2<f32>(hi.x, lo.y), hi)),
        min(segmentMin(q, hi, vec2<f32>(lo.x, hi.y)), segmentMin(q, vec2<f32>(lo.x, hi.y), lo)),
    );
    return m <= p.cutoff2;
}

/// Tiles the footprint actually overlaps (preprocess counts with this).
fn overlappingTileCount(p : Projected) -> u32 {
    let r = footprintRect(p);
    var n = 0u;
    for (var ty = r.y; ty < r.w; ty = ty + 1) {
        for (var tx = r.x; tx < r.z; tx = tx + 1) {
            if (tileOverlaps(p, tx, ty)) {
                n = n + 1u;
            }
        }
    }
    return n;
}

/// Top depthBits of the positive-float depth's bit pattern; orders like the value.
fn depthKey(depth : f32) -> u32 {
    return bitcast<u32>(max(depth, 0.0)) >> (31u - params.depthBits);
}

fn project(si : u32) -> Projected {
    let s = splats[si];
    let center = s.posPad.xyz;
    let cam = params.view * vec4<f32>(center, 1.0);
    let pos2d = params.proj * cam;
    if (pos2d.w <= 0.0) {
        return culled();
    }

    let focal = vec2<f32>(
        0.5 * params.viewport.x * params.proj[0][0],
        0.5 * params.viewport.y * params.proj[1][1],
    );
    let Vrk = mat3x3<f32>(
        vec3<f32>(s.covA.x, s.covA.y, s.covA.z),
        vec3<f32>(s.covA.y, s.covB.x, s.covB.y),
        vec3<f32>(s.covA.z, s.covB.y, s.covB.z),
    );
    let J = mat3x3<f32>(
        vec3<f32>(focal.x / cam.z, 0.0, -(focal.x * cam.x) / (cam.z * cam.z)),
        vec3<f32>(0.0, -focal.y / cam.z, (focal.y * cam.y) / (cam.z * cam.z)),
        vec3<f32>(0.0, 0.0, 0.0),
    );
    let W = transpose(mat3x3<f32>(
        params.view[0].xyz, params.view[1].xyz, params.view[2].xyz,
    ));
    let T = W * J;
    let cov2d = transpose(T) * Vrk * T;

    let a = cov2d[0][0] + 0.1;
    let d = cov2d[1][1] + 0.1;
    let b = cov2d[0][1];
    let det = a * d - b * b;
    let mid = 0.5 * (a + d);
    let discriminant = mid * mid - det;
    let lambda1 = mid + sqrt(max(0.01, discriminant));
    let lambda2 = mid - sqrt(max(0.01, discriminant));
    let diagonal = normalize(vec2<f32>(b, lambda1 - a + 1e-8));
    let majorAxis = min(sqrt(max(0.0, 2.0 * lambda1)), 512.0) * diagonal;
    let minorAxis = min(sqrt(max(0.0, 2.0 * lambda2)), 512.0) * vec2<f32>(diagonal.y, -diagonal.x);

    // splat.wgsl adds corner·axis / viewport to the NDC centre, i.e. half the
    // axis length in pixels, with y flipped from NDC-up to pixel-down.
    let a1 = 0.5 * vec2<f32>(majorAxis.x, -majorAxis.y);
    let a2 = 0.5 * vec2<f32>(minorAxis.x, -minorAxis.y);
    let len1 = dot(a1, a1);
    let len2 = dot(a2, a2);
    if (len1 <= 0.0 || len2 <= 0.0) {
        return culled();
    }

    // A splat whose peak alpha is already under the cut never contributes.
    let opacity = s.colorOpacity.a;
    if (opacity < MIN_ALPHA) {
        return culled();
    }

    // local = (d·u, d·v) with u = a1/|a1|², v = a2/|a2|², so r² = |local|² is
    // the conic below.
    let u = a1 / len1;
    let v = a2 / len2;

    var p : Projected;
    let ndc = pos2d.xy / pos2d.w;
    p.center = vec2<f32>(
        (ndc.x + 1.0) * 0.5 * params.viewport.x,
        (1.0 - ndc.y) * 0.5 * params.viewport.y,
    );
    p.conic = vec4<f32>(u.x * u.x + v.x * v.x, u.x * u.y + v.x * v.y, u.y * u.y + v.y * v.y, 0.0);
    // Contribution ends at the quad edge (r² = 4) or where opacity·exp(-r²)
    // drops under MIN_ALPHA, whichever comes first. The margin keeps binning
    // conservative against rounding; the composite still tests each pixel exactly.
    p.cutoff2 = min(4.0, log(opacity / MIN_ALPHA)) + CUTOFF_MARGIN;
    p.depth = -cam.z;

    let ext = footprintExtent(p);
    if (p.center.x + ext.x < 0.0 || p.center.y + ext.y < 0.0 ||
        p.center.x - ext.x > params.viewport.x || p.center.y - ext.y > params.viewport.y) {
        return culled();
    }

    let viewDir = normalize(center - params.camPos);
    let rgb = relightSplat(
        max(s.colorOpacity.rgb + evalSh(si, params.shStride, params.shDegree, viewDir), vec3<f32>(0.0)),
        s, params.camPos, params.relight,
    );
    p.color = vec4<f32>(rgb, opacity);
    return p;
}

// ---------------------------------------------------------------------------
// Preprocess
// ---------------------------------------------------------------------------
@compute @workgroup_size(256)
fn cs_preprocess(@builtin(global_invocation_id) gid : vec3<u32>) {
    let si = gid.x;
    if (si >= params.count) {
        return;
    }
    let p = project(si);
    projected[si] = p;
    var touched = 0u;
    if (p.cutoff2 > 0.0) {
        touched = overlappingTileCount(p);
    }
    offsets[si] = touched; // scanned in place into write offsets below
}

// ---------------------------------------------------------------------------
// Scan: tiles-touched counts → global write offsets + list total
// ---------------------------------------------------------------------------
var<workgroup> scanTmp : array<u32, 256>;

@compute @workgroup_size(256)
fn cs_scan_local(
    @builtin(global_invocation_id) gid : vec3<u32>,
    @builtin(local_invocation_index) lidx : u32,
    @builtin(workgroup_id) wid : vec3<u32>,
) {
    let i = gid.x;
    var v = 0u;
    if (i < params.count) {
        v = offsets[i];
    }
    scanTmp[lidx] = v;
    workgroupBarrier();
    // Hillis-Steele inclusive scan; barriers stay in uniform control flow.
    for (var offset = 1u; offset < SCAN_BLOCK; offset = offset << 1u) {
        var add = 0u;
        if (lidx >= offset) {
            add = scanTmp[lidx - offset];
        }
        workgroupBarrier();
        scanTmp[lidx] = scanTmp[lidx] + add;
        workgroupBarrier();
    }
    if (i < params.count) {
        offsets[i] = scanTmp[lidx] - v; // exclusive within the block
    }
    if (lidx == SCAN_BLOCK - 1u) {
        blockSums[wid.x] = scanTmp[lidx];
    }
}

var<workgroup> chunkSums : array<u32, 256>;

@compute @workgroup_size(256)
fn cs_scan_blocks(@builtin(local_invocation_index) lidx : u32) {
    // Exclusive scan of the block sums by one workgroup: each invocation owns a
    // contiguous chunk (same shape as scan_hist in splat-radix-sort.wgsl).
    let blocks = (params.count + SCAN_BLOCK - 1u) / SCAN_BLOCK;
    let chunk = (blocks + 255u) / 256u;
    let start = min(lidx * chunk, blocks);
    let end = min(start + chunk, blocks);

    var sum = 0u;
    for (var i = start; i < end; i = i + 1u) { sum = sum + blockSums[i]; }
    chunkSums[lidx] = sum;
    workgroupBarrier();
    for (var offset = 1u; offset < 256u; offset = offset << 1u) {
        var add = 0u;
        if (lidx >= offset) {
            add = chunkSums[lidx - offset];
        }
        workgroupBarrier();
        chunkSums[lidx] = chunkSums[lidx] + add;
        workgroupBarrier();
    }
    var running = 0u;
    if (lidx > 0u) {
        running = chunkSums[lidx - 1u];
    }
    for (var i = start; i < end; i = i + 1u) {
        let c = blockSums[i];
        blockSums[i] = running;
        running = running + c;
    }

    // Finalise on the GPU: everything downstream sizes itself from these.
    if (lidx == 0u) {
        let needed = chunkSums[255];
        let total = min(needed, params.capacity);
        let padded = (total + LIST_BLOCK - 1u) / LIST_BLOCK * LIST_BLOCK;
        let blockCount = padded / LIST_BLOCK;
        counters[0] = total;
        counters[1] = needed;
        counters[2] = select(0u, 1u, needed > params.capacity);

        // RadixParams per pass (splat-radix-sort.wgsl): pass p reads half p%2 and
        // writes the other, so 4 passes end back in half 0.
        for (var p = 0u; p < RADIX_PASSES; p = p + 1u) {
            let base = p * RADIX_PARAMS_STRIDE;
            radixParams[base + 0u] = padded;
            radixParams[base + 1u] = blockCount;
            radixParams[base + 2u] = p;
            radixParams[base + 3u] = select(params.capacity, 0u, p % 2u == 0u); // inBase
            radixParams[base + 4u] = select(0u, params.capacity, p % 2u == 0u); // outBase
        }

        // [0..3) radix histogram/scatter workgroups, [3..6) tile-range workgroups.
        dispatchArgs[0] = blockCount;
        dispatchArgs[1] = 1u;
        dispatchArgs[2] = 1u;
        dispatchArgs[3] = (total + 255u) / 256u;
        dispatchArgs[4] = 1u;
        dispatchArgs[5] = 1u;
    }
}

@compute @workgroup_size(256)
fn cs_scan_add(
    @builtin(global_invocation_id) gid : vec3<u32>,
    @builtin(workgroup_id) wid : vec3<u32>,
) {
    let i = gid.x;
    if (i < params.count) {
        offsets[i] = offsets[i] + blockSums[wid.x];
    }
}

// ---------------------------------------------------------------------------
// Duplicate: one (tile | depth) key per splat × tile overlapped
// ---------------------------------------------------------------------------
// Sorts past every real key; cs_tile_ranges skips it (its tile id is out of range).
const SENTINEL_KEY : u32 = 0xFFFFFFFFu;

@compute @workgroup_size(256)
fn cs_duplicate(@builtin(global_invocation_id) gid : vec3<u32>) {
    let si = gid.x;
    if (si >= params.count) {
        return;
    }
    // This splat owns slots [start, end) — exactly what preprocess counted.
    // Emission is clamped to them, and any slot left over is filled with a
    // sentinel, so even if this pipeline's float rounding disagreed with
    // preprocess on a borderline tile, it could neither overrun a neighbour's
    // slots nor leave a stale key behind.
    let start = offsets[si];
    var end = counters[1];
    if (si + 1u < params.count) {
        end = offsets[si + 1u];
    }
    end = min(end, params.capacity); // entries past capacity are dropped; the readback grows the list
    var index = start;

    let p = projectedIn[si];
    if (p.cutoff2 > 0.0) {
        let r = footprintRect(p);
        let dk = depthKey(p.depth);
        for (var ty = r.y; ty < r.w; ty = ty + 1) {
            for (var tx = r.x; tx < r.z; tx = tx + 1) {
                if (index < end && tileOverlaps(p, tx, ty)) {
                    let tile = u32(ty) * params.tilesX + u32(tx);
                    keysOut[index] = (tile << params.depthBits) | dk;
                    valuesOut[index] = si;
                    index = index + 1u;
                }
            }
        }
    }
    for (; index < end; index = index + 1u) {
        keysOut[index] = SENTINEL_KEY;
        valuesOut[index] = 0u;
    }
}

// Keys in [total, padded) sort after every real tile id. padded - total <
// LIST_BLOCK, so a fixed LIST_BLOCK / 256 workgroups always covers them.
@compute @workgroup_size(256)
fn cs_fill_padding(@builtin(global_invocation_id) gid : vec3<u32>) {
    let total = counters[0];
    let padded = (total + LIST_BLOCK - 1u) / LIST_BLOCK * LIST_BLOCK;
    let i = total + gid.x;
    if (i < padded) {
        keysOut[i] = SENTINEL_KEY;
        valuesOut[i] = 0u;
    }
}

// ---------------------------------------------------------------------------
// Tile ranges: [start, end) of each tile's run in the sorted list
// ---------------------------------------------------------------------------
@compute @workgroup_size(256)
fn cs_tile_ranges(@builtin(global_invocation_id) gid : vec3<u32>) {
    let i = gid.x;
    let total = counters[0];
    if (i >= total) {
        return;
    }
    let tile = sortedKeys[i] >> params.depthBits;
    if (tile >= params.tilesX * params.tilesY) {
        return;
    }
    if (i == 0u || (sortedKeys[i - 1u] >> params.depthBits) != tile) {
        tileRanges[tile * 2u] = i;
    }
    if (i == total - 1u || (sortedKeys[i + 1u] >> params.depthBits) != tile) {
        tileRanges[tile * 2u + 1u] = i + 1u;
    }
}

// ---------------------------------------------------------------------------
// Composite: each tile blends only its own range, front-to-back
// ---------------------------------------------------------------------------
// Only what the per-pixel loop reads, as three flat arrays (36 B/splat, 9 KiB)
// rather than the 48-byte Projected (12 KiB): less shared memory per workgroup
// and less to load per splat. xy = centre, zw = conic A, B | x = conic C,
// y = opacity, zw = r, g | b.
var<workgroup> batchCenterAB : array<vec4<f32>, 256>;
var<workgroup> batchCOpacityRG : array<vec4<f32>, 256>;
var<workgroup> batchBlue : array<f32, 256>;
var<workgroup> tileRange : vec2<u32>;
var<workgroup> doneCounter : atomic<u32>;
var<workgroup> doneTotal : u32;

@compute @workgroup_size(16, 16)
fn cs_composite(
    @builtin(global_invocation_id) gid : vec3<u32>,
    @builtin(workgroup_id) wid : vec3<u32>,
    @builtin(local_invocation_index) lidx : u32,
) {
    let dims = vec2<u32>(params.viewport);
    let inside = gid.x < dims.x && gid.y < dims.y;
    let pixel = vec2<f32>(gid.xy) + vec2<f32>(0.5); // fragment centre, as the rasterizer samples
    let tile = wid.y * params.tilesX + wid.x;

    if (lidx == 0u) {
        atomicStore(&doneCounter, 0u);
        tileRange = vec2<u32>(tileRangesIn[tile * 2u], tileRangesIn[tile * 2u + 1u]);
    }
    // Uniform for the whole workgroup, as the barriers in the loop require.
    let range = workgroupUniformLoad(&tileRange);
    // A malformed (inverted) range must read as empty: u32 subtraction would wrap
    // to ~4 billion batches and hang the GPU until the watchdog resets the device.
    let listLength = select(0u, range.y - range.x, range.y > range.x);

    // Density mode must see the whole list, so it never early-exits.
    let densityMode = params.debugMode == DEBUG_TILE_DENSITY;
    if (densityMode) {
        if (lidx == 0u) {
            tileCounts[tile] = listLength;
        }
        if (inside) {
            var heat = densityColor(listLength);
            // Darken each tile's top/left edge so the 16×16 grid is visible.
            let local = gid.xy % vec2<u32>(TILE);
            if (local.x == 0u || local.y == 0u) {
                heat = heat * 0.55;
            }
            textureStore(outTex, vec2<i32>(gid.xy), vec4<f32>(heat, 1.0));
        }
        return;
    }

    // Pixels past the canvas edge never accumulate; count them done up front so
    // edge tiles can still early-exit.
    var done = !inside;
    if (done) {
        atomicAdd(&doneCounter, 1u);
    }

    var transmittance = 1.0;
    var color = vec3<f32>(0.0);
    let batches = (listLength + TILE_PIXELS - 1u) / TILE_PIXELS;

    for (var b = 0u; b < batches; b = b + 1u) {
        // Cooperative load: invocation k fetches the k-th entry of this batch.
        // Every entry already overlaps this tile — no per-splat rejection.
        let i = range.x + b * TILE_PIXELS + lidx;
        if (i < range.y) {
            let s = projectedIn[sortedValues[i]];
            batchCenterAB[lidx] = vec4<f32>(s.center, s.conic.x, s.conic.y);
            batchCOpacityRG[lidx] = vec4<f32>(s.conic.z, s.color.a, s.color.r, s.color.g);
            batchBlue[lidx] = s.color.b;
        }
        let batchCount = min(TILE_PIXELS, listLength - b * TILE_PIXELS);
        workgroupBarrier();

        if (!done) {
            for (var k = 0u; k < batchCount; k = k + 1u) {
                let cab = batchCenterAB[k];
                let cog = batchCOpacityRG[k];
                // -dot(local, local) in splat.wgsl, via the conic.
                let power = -conicForm(vec3<f32>(cab.z, cab.w, cog.x), pixel - cab.xy);
                if (power < -4.0) {
                    continue;
                }
                let alpha = cog.y * exp(power);
                if (alpha < MIN_ALPHA) {
                    continue;
                }
                color += transmittance * alpha * vec3<f32>(cog.z, cog.w, batchBlue[k]);
                transmittance *= 1.0 - alpha;
                if (transmittance < T_EPSILON) {
                    done = true;
                    atomicAdd(&doneCounter, 1u);
                    break;
                }
            }
        }

        // Also fences `batch` before the next batch overwrites it.
        workgroupBarrier();
        if (lidx == 0u) {
            doneTotal = atomicLoad(&doneCounter);
        }
        if (workgroupUniformLoad(&doneTotal) >= TILE_PIXELS) {
            break;
        }
    }

    if (inside) {
        // Black background: whatever transmittance remains shows black, matching
        // the instanced path's clear colour.
        textureStore(outTex, vec2<i32>(gid.xy), vec4<f32>(color, 1.0));
    }
}
