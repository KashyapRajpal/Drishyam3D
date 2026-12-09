import fs from 'fs';
import path from 'path';
import {
  CUTOFF_MARGIN,
  INITIAL_ENTRIES_PER_SPLAT,
  LIST_BLOCK,
  MIN_ALPHA,
  SENTINEL_KEY,
  TILE_SIZE,
  binSplats,
  conicForm,
  conicFromAxes,
  cutoffForOpacity,
  depthKey,
  footprintRect,
  grownCapacity,
  initialCapacity,
  maxCapacity,
  overlappingTiles,
  tileBitsFor,
  tileKey,
  tileOverlaps,
} from '../scripts/engine/tile-binning.js';

const shader = fs.readFileSync(path.join(__dirname, '..', 'assets', 'shaders', 'splat-tile-render.wgsl'), 'utf8');

/** Deterministic LCG. */
function makeRand(seed = 7) {
  let s = seed;
  return () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
}

/** Round splat with pixel half-axis `a` (footprint radius ≈ 2a at full opacity). */
const disc = (center, a, depth = 1, opacity = 1) => ({
  center,
  conic: conicFromAxes([a, 0], [0, a]),
  cutoff2: cutoffForOpacity(opacity),
  depth,
});

describe('shader constants', () => {
  test('match the JS reference', () => {
    expect(shader).toMatch(new RegExp(`const MIN_ALPHA : f32 = ${MIN_ALPHA};`));
    expect(shader).toMatch(new RegExp(`const CUTOFF_MARGIN : f32 = ${CUTOFF_MARGIN};`));
    expect(shader).toMatch(new RegExp(`const TILE : u32 = ${TILE_SIZE}u;`));
    expect(shader).toMatch(/const SENTINEL_KEY : u32 = 0xFFFFFFFFu;/);
  });
});

describe('tileBitsFor', () => {
  test('leaves the all-ones id unused, so the sentinel never names a real tile', () => {
    for (const tiles of [1, 2, 3, 4, 255, 256, 1900, 2048, 3840, 8160, 32400, 65536]) {
      const bits = tileBitsFor(tiles);
      expect(2 ** bits).toBeGreaterThan(tiles);
      expect(SENTINEL_KEY >>> (32 - bits)).toBeGreaterThanOrEqual(tiles);
    }
  });

  test('uses the fewest such bits', () => {
    expect(tileBitsFor(1)).toBe(1);
    expect(tileBitsFor(2)).toBe(2);
    expect(tileBitsFor(1900)).toBe(11);  // 800×600
    expect(tileBitsFor(2048)).toBe(12);  // power of two: needs one more
    expect(tileBitsFor(8160)).toBe(13);  // 1920×1080
  });
});

describe('depthKey', () => {
  test('preserves depth order for positive depths', () => {
    const depths = [0.001, 0.01, 0.5, 1, 1.0005, 2, 10, 1e3, 1e6];
    for (const bits of [17, 19, 21]) {
      const keys = depths.map((d) => depthKey(d, bits));
      for (let i = 1; i < keys.length; i++) expect(keys[i]).toBeGreaterThanOrEqual(keys[i - 1]);
    }
  });

  test('has ~0.05% relative precision with 19 bits (11 mantissa bits)', () => {
    expect(depthKey(1.001, 19)).toBeGreaterThan(depthKey(1.0, 19));
    expect(depthKey(100.1, 19)).toBeGreaterThan(depthKey(100.0, 19));
    expect(depthKey(1.0001, 19)).toBe(depthKey(1.0, 19)); // below the resolution: ties
  });

  test('fits in depthBits', () => {
    expect(depthKey(3e38, 19)).toBeLessThan(2 ** 19);
    expect(depthKey(-5, 19)).toBe(0);
  });
});

describe('tileKey', () => {
  test('orders by tile first, then front-to-back within a tile', () => {
    const bits = 19;
    expect(tileKey(1, 1e6, bits)).toBeLessThan(tileKey(2, 0.001, bits));
    expect(tileKey(5, 1, bits)).toBeLessThan(tileKey(5, 2, bits));
  });

  test('stays unsigned at the top tile id', () => {
    expect(tileKey(1, 1, 31)).toBeGreaterThan(2 ** 31);
  });
});

describe('cutoffForOpacity', () => {
  test('culls splats that can never pass the alpha cut', () => {
    expect(cutoffForOpacity(MIN_ALPHA / 2)).toBe(0);
  });

  test('is the quad edge for opaque splats and shrinks with opacity', () => {
    expect(cutoffForOpacity(1)).toBeCloseTo(4 + CUTOFF_MARGIN, 10);
    const faint = cutoffForOpacity(0.01);
    expect(faint).toBeCloseTo(Math.log(0.01 / MIN_ALPHA) + CUTOFF_MARGIN, 10);
    expect(faint).toBeLessThan(1);
  });
});

describe('footprint → tiles', () => {
  test('a round splat covers the tiles its disc reaches', () => {
    // Half-axis 5 → footprint radius ≈ 10 px around (24, 24): tiles 0..2 on each axis.
    expect(footprintRect(disc([24, 24], 5), 10, 10)).toEqual({ x0: 0, y0: 0, x1: 3, y1: 3 });
    expect(overlappingTiles(disc([24, 24], 1), 10, 10)).toEqual([[1, 1]]);
  });

  test('clamps to the grid and reports off-grid splats as empty', () => {
    expect(overlappingTiles(disc([-100, 8], 2), 10, 10)).toEqual([]);
    const r = footprintRect(disc([155, 155], 25), 10, 10);
    expect(r).toMatchObject({ x1: 10, y1: 10 });
  });

  test('a thin diagonal splat lists far fewer tiles than its bounding box', () => {
    const d = Math.SQRT1_2;
    const p = { center: [80, 80], conic: conicFromAxes([30 * d, 30 * d], [0.5 * d, -0.5 * d]), cutoff2: cutoffForOpacity(1), depth: 1 };
    const r = footprintRect(p, 20, 20);
    const boxTiles = (r.x1 - r.x0) * (r.y1 - r.y0);
    const tiles = overlappingTiles(p, 20, 20);
    expect(tiles.length).toBeLessThan(boxTiles * 0.6);
    for (const [tx, ty] of tiles) expect(Math.abs(tx - ty)).toBeLessThanOrEqual(1); // hugs the diagonal
  });

  test('a faint splat lists fewer tiles than an opaque one of the same shape', () => {
    const opaque = overlappingTiles(disc([64, 64], 20, 1, 1), 10, 10).length;
    const faint = overlappingTiles(disc([64, 64], 20, 1, 0.01), 10, 10).length;
    expect(faint).toBeLessThan(opaque);
  });

  test('never drops a tile holding a pixel centre that can contribute (brute force)', () => {
    const rand = makeRand(11);
    const tilesX = 8, tilesY = 8;
    for (let n = 0; n < 300; n++) {
      const angle = rand() * Math.PI;
      const major = 0.5 + rand() * 30;
      const minor = 0.2 + rand() * major;
      const c = Math.cos(angle), s = Math.sin(angle);
      const opacity = MIN_ALPHA + rand() * (1 - MIN_ALPHA);
      const p = {
        center: [rand() * tilesX * TILE_SIZE, rand() * tilesY * TILE_SIZE],
        conic: conicFromAxes([major * c, major * s], [-minor * s, minor * c]),
        cutoff2: cutoffForOpacity(opacity),
        depth: 1,
      };
      const listed = new Set(overlappingTiles(p, tilesX, tilesY).map(([x, y]) => `${x},${y}`));
      // Exactly the composite's per-pixel acceptance, without the binning margin.
      const exactCut = Math.min(4, Math.log(opacity / MIN_ALPHA));
      for (let py = 0; py < tilesY * TILE_SIZE; py++) {
        for (let px = 0; px < tilesX * TILE_SIZE; px++) {
          const r2 = conicForm(p.conic, px + 0.5 - p.center[0], py + 0.5 - p.center[1]);
          if (r2 <= exactCut) {
            expect(listed.has(`${Math.floor(px / TILE_SIZE)},${Math.floor(py / TILE_SIZE)}`)).toBe(true);
          }
        }
      }
    }
  });

  test('every listed tile passes the exact test and lies in the bounding box', () => {
    const p = { center: [50, 70], conic: conicFromAxes([12, 5], [-2, 4.8]), cutoff2: cutoffForOpacity(0.6), depth: 1 };
    const r = footprintRect(p, 10, 10);
    for (const [tx, ty] of overlappingTiles(p, 10, 10)) {
      expect(tileOverlaps(p, tx, ty)).toBe(true);
      expect(tx >= r.x0 && tx < r.x1 && ty >= r.y0 && ty < r.y1).toBe(true);
    }
  });
});

describe('binSplats', () => {
  const grid = { tilesX: 4, tilesY: 4 };

  test('builds contiguous, front-to-back per-tile ranges', () => {
    const projected = [
      disc([8, 8], 2, 5),                        // tile 0 only, far
      disc([8, 8], 2, 1),                        // tile 0 only, near
      disc([16, 8], 2, 3),                       // straddles tiles 0 and 1
      { ...disc([0, 0], 1), cutoff2: 0 },        // culled
    ];
    const { values, ranges, total, overflow } = binSplats(projected, grid);
    expect(total).toBe(4);
    expect(overflow).toBe(false);

    const tile0 = values.slice(ranges[0], ranges[1]);
    expect(Array.from(tile0)).toEqual([1, 2, 0]); // near → far
    const tile1 = values.slice(ranges[2], ranges[3]);
    expect(Array.from(tile1)).toEqual([2]);
    // Untouched tiles have empty ranges.
    expect(ranges[4 * 2 + 1] - ranges[4 * 2]).toBe(0);
  });

  test('every entry lands in exactly the tile its key names', () => {
    const projected = Array.from({ length: 50 }, (_, i) => disc([(i * 7) % 64, (i * 13) % 64], 0.5 + (i % 9) / 2, 1 + (i % 5) * 0.37));
    const { keys, ranges, depthBits } = binSplats(projected, grid);
    for (let tile = 0; tile < 16; tile++) {
      for (let i = ranges[tile * 2]; i < ranges[tile * 2 + 1]; i++) {
        expect(keys[i] >>> depthBits).toBe(tile);
      }
    }
  });

  test('drops entries past capacity and flags the overflow', () => {
    const projected = [disc([32, 32], 20, 1)]; // covers all 16 tiles
    const { total, overflow, keys } = binSplats(projected, { ...grid, capacity: 10 });
    expect(total).toBe(10);
    expect(keys).toHaveLength(10);
    expect(overflow).toBe(true);
  });
});

describe('key-list capacity', () => {
  const maxBinding = 128 * 1024 * 1024;

  test('starts at INITIAL_ENTRIES_PER_SPLAT entries per splat, block-aligned, with a floor', () => {
    expect(initialCapacity(85329, maxBinding)).toBe(Math.ceil(85329 * INITIAL_ENTRIES_PER_SPLAT / LIST_BLOCK) * LIST_BLOCK);
    expect(initialCapacity(10, maxBinding)).toBe(64 * 1024);
    expect(initialCapacity(10, maxBinding) % LIST_BLOCK).toBe(0);
  });

  test('grows with headroom once 90% full, and never shrinks', () => {
    expect(grownCapacity(1 << 20, 500_000, maxBinding)).toBe(1 << 20);
    const grown = grownCapacity(1 << 20, 1_000_000, maxBinding);
    expect(grown).toBeGreaterThanOrEqual(1_500_000);
    expect(grown % LIST_BLOCK).toBe(0);
  });

  test('never exceeds one storage binding for a two-half u32 buffer', () => {
    expect(maxCapacity(maxBinding)).toBe(16 * 1024 * 1024);
    expect(grownCapacity(1 << 20, 1e9, maxBinding)).toBe(maxCapacity(maxBinding));
  });

  // Duplicated-list lengths measured on the cluster-fly ladder and on the current
  // exact footprint (see the WHY comment on INITIAL_ENTRIES_PER_SPLAT). Each must
  // fit its initial list with no regrow.
  const measured = [
    { scene: 'fly S', splats: 25_600, entries: 73_000 },
    { scene: 'plant', splats: 85_000, entries: 92_000 },
    { scene: 'fly M', splats: 146_000, entries: 290_000 },
    { scene: 'fly L', splats: 302_000, entries: 518_000 },
    // Current renderer, 85k capture, worst pose (rot (0.4, 0.8) at zoom 2): 1.346 entries/splat.
    { scene: 'capture 1.346x', splats: 85_000, entries: Math.round(1.346 * 85_000) },
    // Current renderer, 1M cloud, close zoom 2: 1.33 entries/splat.
    { scene: 'cloud 1M 1.33x', splats: 1_000_000, entries: Math.round(1.33 * 1_000_000) },
  ];

  test.each(measured)('$scene ($splats splats, $entries entries) fits without regrowth', ({ splats, entries }) => {
    const cap = initialCapacity(splats, maxBinding);
    expect(entries).toBeLessThanOrEqual(cap);
    expect(grownCapacity(cap, entries, maxBinding)).toBe(cap);
  });

  test('the per-splat multiplier clears the worst measured ratio under the 90% grow threshold', () => {
    const worst = Math.max(...measured.map((m) => m.entries / m.splats));
    expect(INITIAL_ENTRIES_PER_SPLAT * 0.9).toBeGreaterThan(worst);
  });

  test('a 1M cloud starts at INITIAL_ENTRIES_PER_SPLAT entries per splat', () => {
    expect(initialCapacity(1_000_000, maxBinding)).toBe(Math.ceil(1_000_000 * INITIAL_ENTRIES_PER_SPLAT / LIST_BLOCK) * LIST_BLOCK);
  });

  test('the initial capacity never exceeds maxCapacity, for any splat count or binding size', () => {
    for (const bytes of [16 * 1024 * 1024, maxBinding, 256 * 1024 * 1024, 2 * 1024 * 1024 * 1024]) {
      for (const n of [0, 1, 10, 25_600, 302_000, 1_000_000, 10_000_000, 100_000_000]) {
        const cap = initialCapacity(n, bytes);
        expect(cap).toBeLessThanOrEqual(maxCapacity(bytes));
        expect(cap % LIST_BLOCK).toBe(0);
      }
    }
  });
});
