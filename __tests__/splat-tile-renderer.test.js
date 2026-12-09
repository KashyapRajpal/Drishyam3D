import fs from 'fs';
import path from 'path';
import { TILE_SIZE, tileGrid } from '../scripts/engine/renderers/splat-tile-renderer.js';
import { LIST_BLOCK } from '../scripts/engine/tile-binning.js';

const shader = fs.readFileSync(
  path.join(__dirname, '..', 'assets', 'shaders', 'splat-tile-render.wgsl'),
  'utf8',
);

describe('tile grid', () => {
  test('covers partial tiles at the right and bottom edges', () => {
    expect(tileGrid(800, 600)).toEqual({ tilesX: 50, tilesY: 38 });
    expect(tileGrid(16, 16)).toEqual({ tilesX: 1, tilesY: 1 });
    expect(tileGrid(17, 1)).toEqual({ tilesX: 2, tilesY: 1 });
  });
});

describe('splat-tile-render.wgsl contract', () => {
  test('tile size matches the JS constant and the composite workgroup', () => {
    expect(shader).toMatch(new RegExp(`const TILE : u32 = ${TILE_SIZE}u;`));
    expect(shader).toMatch(new RegExp(`@workgroup_size\\(${TILE_SIZE}, ${TILE_SIZE}\\)\\s*\\nfn cs_composite`));
  });

  test('exposes every pipeline stage the renderer builds', () => {
    for (const entry of ['cs_preprocess', 'cs_scan_local', 'cs_scan_blocks', 'cs_scan_add',
      'cs_duplicate', 'cs_fill_padding', 'cs_tile_ranges', 'cs_composite']) {
      expect(shader).toMatch(new RegExp(`fn ${entry}\\(`));
    }
    expect(shader).not.toMatch(/cs_test_pattern/);
  });

  test('list block matches the radix block and the JS reference', () => {
    expect(shader).toMatch(new RegExp(`const LIST_BLOCK : u32 = ${LIST_BLOCK}u;`));
    const radix = fs.readFileSync(path.join(__dirname, '..', 'assets', 'shaders', 'splat-radix-sort.wgsl'), 'utf8');
    expect(radix).toMatch(new RegExp(`const BLOCK\\s*: u32 = ${LIST_BLOCK}u;`));
  });

  test('composite reads per-tile ranges, not the whole list', () => {
    expect(shader).toMatch(/tileRangesIn\[tile \* 2u\]/);
    expect(shader).not.toMatch(/overlapScan/);
  });

  test('relies on the shared SH evaluator rather than its own copy', () => {
    expect(shader).toMatch(/evalSh\(si, params\.shStride, params\.shDegree, viewDir\)/);
    expect(shader).not.toMatch(/fn\s+evalSh\s*\(/);
  });
});
