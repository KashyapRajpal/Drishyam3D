/**
 * @file Tile-density debug helpers shared by the tile renderer and the UI legend.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 *
 * The heatmap itself is drawn in splat-tile-render.wgsl; this module mirrors
 * its colormap and log scale so the legend agrees with the image, and
 * summarises the per-tile counts read back from the GPU for the stats overlay.
 */

/** Heatmap spans 0 … 2^16 overlapping splats. Must match splat-tile-render.wgsl. */
export const DENSITY_LOG2_MAX = 16;

/** Legend ticks: overlapping-splat counts at evenly spaced log2 positions. Frozen: shared by the legend. */
export const DENSITY_TICKS = Object.freeze([1, 16, 256, 4096, 65536]);

const RED4 = [0.13572138, 4.61539260, -42.66032258, 132.13108234];
const GREEN4 = [0.09140261, 2.19418839, 4.84296658, -14.18503333];
const BLUE4 = [0.10667330, 12.64194608, -60.58204836, 110.36276771];
const RED2 = [-152.94239396, 59.28637943];
const GREEN2 = [4.27729857, 2.82956604];
const BLUE2 = [-89.90310912, 27.34824973];

const clamp01 = (v) => Math.min(1, Math.max(0, v));

/**
 * Turbo colormap (Mikhailov 2019, polynomial fit) — same fit as turbo() in the shader.
 * @param {number} t position in [0, 1]
 * @returns {[number, number, number]} rgb in [0, 1]
 */
export function turbo(t) {
    const x = clamp01(t);
    const v4 = [1, x, x * x, x * x * x];
    const v2 = [v4[2] * v4[2], v4[3] * v4[2]];
    const channel = (c4, c2) =>
        clamp01(v4[0] * c4[0] + v4[1] * c4[1] + v4[2] * c4[2] + v4[3] * c4[3] + v2[0] * c2[0] + v2[1] * c2[1]);
    return [channel(RED4, RED2), channel(GREEN4, GREEN2), channel(BLUE4, BLUE2)];
}

/** Heatmap position of an overlap count — log2 scale, as the shader computes it. */
export function densityToUnit(count) {
    if (count <= 0) return 0;
    return clamp01(Math.log2(count + 1) / DENSITY_LOG2_MAX);
}

/** CSS linear-gradient stops for the legend bar. */
export function densityGradientCss(steps = 16) {
    const stops = [];
    for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const [r, g, b] = turbo(t).map((c) => Math.round(c * 255));
        stops.push(`rgb(${r}, ${g}, ${b}) ${(t * 100).toFixed(1)}%`);
    }
    return `linear-gradient(to right, ${stops.join(', ')})`;
}

/**
 * Summarises per-tile overlap counts.
 *
 * `totalEntries` is the sum over tiles — exactly the length of the (tile,
 * depth) key list the milestone-3 renderer must sort, so it sizes that buffer.
 * @param {Uint32Array|number[]} counts one entry per tile
 * @returns {{ tiles: number, occupiedTiles: number, maxPerTile: number, meanPerOccupiedTile: number, totalEntries: number }}
 */
export function summarizeTileCounts(counts) {
    let occupiedTiles = 0;
    let maxPerTile = 0;
    let totalEntries = 0;
    for (let i = 0; i < counts.length; i++) {
        const c = counts[i];
        if (c > 0) occupiedTiles++;
        if (c > maxPerTile) maxPerTile = c;
        totalEntries += c;
    }
    return {
        tiles: counts.length,
        occupiedTiles,
        maxPerTile,
        meanPerOccupiedTile: occupiedTiles ? totalEntries / occupiedTiles : 0,
        totalEntries,
    };
}
