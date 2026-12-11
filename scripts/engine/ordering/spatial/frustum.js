/**
 * @file Frustum planes from a view-projection matrix + AABB test.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 *
 * Pure (no GPU): extracts the six world-space frustum planes from a column-major
 * view-projection matrix (Gribb–Hartmann) and tests an AABB against them. The
 * Culled reduction uploads these planes and mirrors `aabbInFrustum` in WGSL to
 * reject whole grid cells. Matches createPerspectiveMatrix — GL-style clip z in
 * [-w, w] — so the near/far planes use r3±r2; culling is conservative relative
 * to WebGPU's tighter [0, w] hardware clip (it never rejects a visible cell).
 */
import { multiplyMatrices } from '../../matrix.js';

// Row r of a column-major mat4 (element (row, col) lives at col*4 + row).
function row(m, r) { return [m[r], m[4 + r], m[8 + r], m[12 + r]]; }
function addv(a, b) { return [a[0] + b[0], a[1] + b[1], a[2] + b[2], a[3] + b[3]]; }
function subv(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2], a[3] - b[3]]; }

function normalizePlane(p) {
    const len = Math.hypot(p[0], p[1], p[2]) || 1;
    return [p[0] / len, p[1] / len, p[2] / len, p[3] / len];
}

/** VP = proj · view (column-major). */
export function viewProjection(proj, view) {
    return multiplyMatrices(proj, view);
}

/**
 * Six world-space frustum planes [a, b, c, d] with the convention
 * `a*x + b*y + c*z + d >= 0` for points inside the frustum.
 * Order: left, right, bottom, top, near, far.
 * @param {Float32Array|number[]} vp column-major view-projection matrix
 */
export function extractFrustumPlanes(vp) {
    const r0 = row(vp, 0), r1 = row(vp, 1), r2 = row(vp, 2), r3 = row(vp, 3);
    return [
        normalizePlane(addv(r3, r0)), // left:   w + x >= 0
        normalizePlane(subv(r3, r0)), // right:  w - x >= 0
        normalizePlane(addv(r3, r1)), // bottom: w + y >= 0
        normalizePlane(subv(r3, r1)), // top:    w - y >= 0
        normalizePlane(addv(r3, r2)), // near:   w + z >= 0  (GL clip z in [-w, w])
        normalizePlane(subv(r3, r2)), // far:    w - z >= 0
    ];
}

/**
 * The six planes flattened to 24 numbers (a, b, c, d per plane, in extractFrustumPlanes
 * order). Float64 by default, so counts computed from them match the double-precision
 * planes exactly.
 * @param {number[][]} planes from extractFrustumPlanes
 * @param {Float64Array} [out] destination, length 24 (allocated when omitted)
 * @returns {Float64Array}
 */
export function flattenPlanes(planes, out = new Float64Array(24)) {
    for (let i = 0; i < 6; i++) out.set(planes[i], i * 4);
    return out;
}

/**
 * Positive-vertex test of the box bounds[off..off+5] (min xyz, max xyz) against flat
 * planes. Allocation-free: the inner loop of cellVisibility and countVisibleSplats.
 */
function boxInFrustum(flat, bounds, off) {
    for (let i = 0; i < 24; i += 4) {
        const a = flat[i], b = flat[i + 1], c = flat[i + 2], d = flat[i + 3];
        // Positive vertex: the box corner farthest along this plane's normal.
        const px = a >= 0 ? bounds[off + 3] : bounds[off];
        const py = b >= 0 ? bounds[off + 4] : bounds[off + 1];
        const pz = c >= 0 ? bounds[off + 5] : bounds[off + 2];
        if (a * px + b * py + c * pz + d < 0) return false;
    }
    return true;
}

/**
 * Conservative AABB-vs-frustum test using the positive-vertex method. Returns
 * false only when the box lies fully outside some plane, so it never produces a
 * false negative (never culls a box that is actually visible).
 * @param {number[][]} planes six [a,b,c,d] planes from extractFrustumPlanes
 * @param {number[]} min AABB min corner
 * @param {number[]} max AABB max corner
 */
export function aabbInFrustum(planes, min, max) {
    return boxInFrustum(flattenPlanes(planes), [min[0], min[1], min[2], max[0], max[1], max[2]], 0);
}

/**
 * Per-cell visibility for a grid against frustum planes — the CPU twin of the
 * `cull_cells` compute pass (splat-cull.wgsl). Returned as 0/1 per linear cell.
 * @param {{cellCount:number, bounds:Float64Array}} grid from buildGrid
 * @param {number[][]} planes from extractFrustumPlanes
 * @returns {Uint8Array} length grid.cellCount
 */
export function cellVisibility(grid, planes) {
    const flat = flattenPlanes(planes);
    const vis = new Uint8Array(grid.cellCount);
    for (let c = 0; c < grid.cellCount; c++) {
        vis[c] = boxInFrustum(flat, grid.bounds, c * 6) ? 1 : 0;
    }
    return vis;
}

/**
 * Exact visible-splat count: the summed populations of the visible cells. The same
 * test as cellVisibility, without the per-cell array, so it is cheap enough to call
 * on demand (the stats overlay) with no allocation.
 * @param {{cellCount:number, bounds:Float64Array, cellStart:Uint32Array}} grid from buildGrid
 * @param {Float64Array} flat planes from flattenPlanes
 * @returns {number}
 */
export function countVisibleSplats(grid, flat) {
    const { bounds, cellStart } = grid;
    let visible = 0;
    for (let c = 0; c < grid.cellCount; c++) {
        if (boxInFrustum(flat, bounds, c * 6)) visible += cellStart[c + 1] - cellStart[c];
    }
    return visible;
}
