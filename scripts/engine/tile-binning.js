/**
 * @file Tile binning reference — the (tile, depth) key-list construction the
 *       tile renderer performs on the GPU, in plain JS.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 *
 * Mirrors splat-tile-render.wgsl (footprint / tileOverlaps / depthKey /
 * duplicate / tile_ranges) so the maths is unit-tested
 * (__tests__/tile-binning.test.js) before it runs on the GPU — the same
 * JS-first pattern as ordering/radix-reference.js.
 *
 * Footprint. A splat's screen footprint is { d : r²(d) ≤ cutoff2 } where
 *   r²(d) = A·dx² + 2B·dx·dy + C·dy²
 * is the squared quad-local radius splat.wgsl evaluates, and cutoff2 is the
 * smaller of the quad edge (4) and the r² at which opacity·exp(-r²) drops under
 * the 1/255 alpha cut. A tile gets an entry only if some *pixel centre* in it is
 * inside the footprint — an exact test, much tighter than a bounding circle for
 * the thin, tilted splats captures are full of.
 *
 * Key layout (32 bits): [ tile id | depth bits ].
 *   - The tile id takes the high `tileBits`, so an ascending sort groups each
 *     tile's entries contiguously. tileBits is chosen so 2^tileBits > tiles:
 *     the all-ones id then never names a real tile, which is what makes
 *     SENTINEL_KEY safe to leave in the list.
 *   - The depth takes the low `depthBits = 32 - tileBits`: the top bits of the
 *     view depth's IEEE-754 pattern. For positive floats the bit pattern orders
 *     like the value, so no near/far range is needed and precision is relative
 *     (8 exponent bits + (depthBits - 8) mantissa bits). Within a tile the sort
 *     is therefore front-to-back — exactly the order the compositor wants.
 */

export const TILE_SIZE = 16;
/** Radix block size — key-list capacity is kept a multiple of it (see radix-reference.js). */
export const LIST_BLOCK = 4096;
/**
 * Entries the key list starts with, per splat (grown on demand from the readback).
 * WHY 4: measured on the GPU (AMD Radeon Pro 5500M), SH3, tile mode, a zoom
 * sweep 0.8–5 at rotations (0, 0) and (0.4, 0.8) plus the side/top visual poses:
 * the 85k-splat capture needs 0.684–1.346 entries/splat (max at rot (0.4, 0.8),
 * zoom 2) and a 1M-splat cloud 0.731–1.330; no pose overflowed on its first frame.
 * The densest scene on record is the synthetic cluster-fly ladder (fly S, 2.85
 * entries/splat; see the capacity tests). The renderer regrows once a frame's need
 * passes 90% of capacity (grownCapacity), so 4 keeps every measured scene under
 * that threshold (3.6 entries/splat) — 3 would regrow fly S — and starts a 1M
 * cloud at ~4M entries (64 MB of keys + values, 16 B per entry) rather than 8M
 * (131 MB). Density above 3.6 entries/splat regrows after the first readback; a
 * frame that needs more than 4 drops the excess, as the stats report.
 * Very large clouds hit maxCapacity() instead, which bounds the cost.
 * Clouds under 16k splats are held to MIN_CAPACITY (64k).
 */
export const INITIAL_ENTRIES_PER_SPLAT = 4;
/** Alpha below which a splat pixel is discarded — same constant as splat.wgsl. */
export const MIN_ALPHA = 0.00392;
/** r² slack so float rounding never drops a contributing tile. */
export const CUTOFF_MARGIN = 0.01;
/** Pads unused list slots; its tile id is out of range, so ranges skip it. */
export const SENTINEL_KEY = 0xFFFFFFFF;
const MIN_CAPACITY = 64 * 1024;

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);

export const alignUp = (n, a) => Math.ceil(n / a) * a;

/**
 * Bits for a tile id: the fewest with 2^bits > tileCount (so the all-ones
 * sentinel id is never a real tile), and at least 1 so depthBits never reaches
 * 32 (a WGSL shift of 32 is invalid).
 */
export function tileBitsFor(tileCount) {
    return Math.max(1, Math.ceil(Math.log2(tileCount + 1)));
}

/** Top `depthBits` of the positive-float depth's bit pattern (order-preserving). */
export function depthKey(depth, depthBits) {
    f32[0] = Math.max(depth, 0);
    return u32[0] >>> (31 - depthBits);
}

/** Full sort key for one splat × tile entry. */
export function tileKey(tileId, depth, depthBits) {
    // >>> 0 keeps the result an unsigned 32-bit integer in JS.
    return ((tileId << depthBits) | depthKey(depth, depthBits)) >>> 0;
}

/**
 * Conic (A, B, C) for pixel-space half-axes a1 ⟂ a2, as the shader builds it:
 * local = (d·a1/|a1|², d·a2/|a2|²) and r² = |local|².
 */
export function conicFromAxes(a1, a2) {
    const l1 = a1[0] * a1[0] + a1[1] * a1[1];
    const l2 = a2[0] * a2[0] + a2[1] * a2[1];
    const u = [a1[0] / l1, a1[1] / l1];
    const v = [a2[0] / l2, a2[1] / l2];
    return [u[0] * u[0] + v[0] * v[0], u[0] * u[1] + v[0] * v[1], u[1] * u[1] + v[1] * v[1]];
}

/** Squared local radius past which a splat of this opacity contributes nothing; 0 = culled. */
export function cutoffForOpacity(opacity) {
    if (opacity < MIN_ALPHA) return 0;
    return Math.min(4, Math.log(opacity / MIN_ALPHA)) + CUTOFF_MARGIN;
}

export function conicForm([A, B, C], dx, dy) {
    return A * dx * dx + 2 * B * dx * dy + C * dy * dy;
}

/** Half-size of the axis-aligned box around the footprint. */
export function footprintExtent({ conic: [A, B, C], cutoff2 }) {
    const det = A * C - B * B;
    return [Math.sqrt(cutoff2 * C / det), Math.sqrt(cutoff2 * A / det)];
}

/** Tiles the footprint's box covers: half-open [x0, x1) × [y0, y1), clamped to the grid. */
export function footprintRect(p, tilesX, tilesY) {
    const [ex, ey] = footprintExtent(p);
    return {
        x0: Math.max(Math.floor((p.center[0] - ex) / TILE_SIZE), 0),
        y0: Math.max(Math.floor((p.center[1] - ey) / TILE_SIZE), 0),
        x1: Math.min(Math.floor((p.center[0] + ex) / TILE_SIZE) + 1, tilesX),
        y1: Math.min(Math.floor((p.center[1] + ey) / TILE_SIZE) + 1, tilesY),
    };
}

/** min over t ∈ [0, 1] of r²(a + t·(b − a)). */
function segmentMin(q, ax, ay, bx, by) {
    const ex = bx - ax;
    const ey = by - ay;
    const ee = conicForm(q, ex, ey);
    const ae = q[0] * ax * ex + q[1] * (ax * ey + ay * ex) + q[2] * ay * ey;
    const t = Math.min(1, Math.max(0, -ae / Math.max(ee, 1e-20)));
    return conicForm(q, ax + t * ex, ay + t * ey);
}

/** Exact test: can any pixel centre in tile (tx, ty) fall inside the footprint? */
export function tileOverlaps(p, tx, ty) {
    const lx = tx * TILE_SIZE + 0.5 - p.center[0];
    const ly = ty * TILE_SIZE + 0.5 - p.center[1];
    const hx = lx + TILE_SIZE - 1;
    const hy = ly + TILE_SIZE - 1;
    if (lx <= 0 && hx >= 0 && ly <= 0 && hy >= 0) return true;
    const q = p.conic;
    const m = Math.min(
        segmentMin(q, lx, ly, hx, ly), segmentMin(q, hx, ly, hx, hy),
        segmentMin(q, hx, hy, lx, hy), segmentMin(q, lx, hy, lx, ly),
    );
    return m <= p.cutoff2;
}

/** Tiles (as [tx, ty]) the footprint overlaps, in the shader's emit order. */
export function overlappingTiles(p, tilesX, tilesY) {
    if (!(p.cutoff2 > 0)) return [];
    const r = footprintRect(p, tilesX, tilesY);
    const tiles = [];
    for (let ty = r.y0; ty < r.y1; ty++) {
        for (let tx = r.x0; tx < r.x1; tx++) {
            if (tileOverlaps(p, tx, ty)) tiles.push([tx, ty]);
        }
    }
    return tiles;
}

/**
 * Initial key-list capacity for a splat count, as a multiple of LIST_BLOCK and
 * bounded by what a single storage binding can hold (keys and values are each
 * stored as two ping-pong halves of u32).
 */
export function initialCapacity(splatCount, maxBindingBytes) {
    return clampCapacity(alignUp(Math.max(splatCount * INITIAL_ENTRIES_PER_SPLAT, MIN_CAPACITY), LIST_BLOCK), maxBindingBytes);
}

/** Capacity after a frame needed `entries`: grow with 50% headroom, never shrink. */
export function grownCapacity(current, entries, maxBindingBytes) {
    if (entries <= current * 0.9) return current;
    const target = 2 ** Math.ceil(Math.log2(Math.max(entries * 1.5, 1)));
    return clampCapacity(Math.max(current, alignUp(target, LIST_BLOCK)), maxBindingBytes);
}

export function maxCapacity(maxBindingBytes) {
    return Math.floor(maxBindingBytes / (2 * 4) / LIST_BLOCK) * LIST_BLOCK;
}

function clampCapacity(capacity, maxBindingBytes) {
    return Math.min(capacity, maxCapacity(maxBindingBytes));
}

/**
 * Reference for the whole binning step.
 * @param {{center:[number,number], conic:[number,number,number], cutoff2:number, depth:number}[]} projected
 *        per-splat footprints; cutoff2 <= 0 marks a culled splat
 * @param {{tilesX:number, tilesY:number, capacity?:number}} grid
 * @returns {{ keys: Uint32Array, values: Uint32Array, ranges: Uint32Array, total: number, overflow: boolean, depthBits: number }}
 *          keys/values sorted ascending; ranges holds [start, end) per tile
 */
export function binSplats(projected, { tilesX, tilesY, capacity = Infinity }) {
    const tileCount = tilesX * tilesY;
    const depthBits = 32 - tileBitsFor(tileCount);

    // Preprocess + duplicate. Entries past capacity are dropped, as on the GPU.
    const entries = [];
    let offset = 0;
    projected.forEach((p, si) => {
        for (const [tx, ty] of overlappingTiles(p, tilesX, tilesY)) {
            if (offset < capacity) entries.push({ key: tileKey(ty * tilesX + tx, p.depth, depthBits), value: si });
            offset++;
        }
    });
    const rawTotal = offset;
    const total = Math.min(rawTotal, capacity);

    entries.sort((a, b) => a.key - b.key);

    // Tile ranges: boundaries where the tile id changes.
    const ranges = new Uint32Array(tileCount * 2);
    entries.forEach((e, i) => {
        const tile = e.key >>> depthBits;
        if (i === 0 || (entries[i - 1].key >>> depthBits) !== tile) ranges[tile * 2] = i;
        if (i === entries.length - 1 || (entries[i + 1].key >>> depthBits) !== tile) ranges[tile * 2 + 1] = i + 1;
    });

    return {
        keys: Uint32Array.from(entries, (e) => e.key),
        values: Uint32Array.from(entries, (e) => e.value),
        ranges,
        total,
        overflow: rawTotal > total,
        depthBits,
    };
}
