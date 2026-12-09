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

describe('tile renderer relight params', () => {
  const { SplatTileRenderer, TILE_DEBUG_MODES, RELIGHT_PARAMS_OFFSET } = require('../scripts/engine/renderers/splat-tile-renderer.js');
  const { RELIGHT_VIEW } = require('../scripts/engine/splat-relight.js');

  function written(setup) {
    const device = { queue: { writeBuffer: jest.fn() } };
    const renderer = new SplatTileRenderer(device, 'bgra8unorm');
    renderer.sizeRes = { tilesX: 2, tilesY: 2 };
    renderer.paramsBuffer = {};
    setup(renderer);
    renderer._writeParams(
      { device, viewMatrix: new Float32Array(16), projectionMatrix: new Float32Array(16), width: 32, height: 32 },
      { count: 1, shDegree: 0 },
    );
    return { f32: renderer.paramsData, u32: renderer.paramsU32 };
  }
  const AMOUNT = RELIGHT_PARAMS_OFFSET + 7;
  const VIEW = RELIGHT_PARAMS_OFFSET + 9;

  test('normals is a tile debug mode', () => {
    expect(TILE_DEBUG_MODES.normals).toBe(2);
  });

  test('relight disabled writes amount 0 and the colour view', () => {
    const { f32, u32 } = written(() => {});
    expect(f32[AMOUNT]).toBe(0);
    expect(u32[VIEW]).toBe(RELIGHT_VIEW.color);
  });

  test('enabled relight writes its amount; normals debug selects the normals view', () => {
    let { f32, u32 } = written((r) => r.setRelight({ enabled: true, amount: 0.5 }));
    expect(f32[AMOUNT]).toBe(0.5);
    expect(u32[VIEW]).toBe(RELIGHT_VIEW.color);
    ({ u32 } = written((r) => { r.setRelight({ enabled: true }); r.setDebugMode('normals'); }));
    expect(u32[VIEW]).toBe(RELIGHT_VIEW.normals);
    expect(u32[42]).toBe(2);
  });

  test('the relight uniform is cached: stable across frames, rebuilt on change', () => {
    const relight = require('../scripts/engine/splat-relight.js');
    const spy = jest.spyOn(relight, 'relightUniform');
    const device = { queue: { writeBuffer: jest.fn() } };
    const renderer = new SplatTileRenderer(device, 'bgra8unorm');
    renderer.sizeRes = { tilesX: 2, tilesY: 2 };
    renderer.paramsBuffer = {};
    const frame = { device, viewMatrix: new Float32Array(16), projectionMatrix: new Float32Array(16), width: 32, height: 32 };
    try {
      renderer._writeParams(frame, { count: 1, shDegree: 0 });
      const first = renderer.relightU;
      spy.mockClear();
      renderer._writeParams(frame, { count: 1, shDegree: 0 });
      renderer._writeParams(frame, { count: 1, shDegree: 0 });
      expect(spy).not.toHaveBeenCalled();
      expect(renderer.relightU).toBe(first);
      renderer.setRelight({ enabled: true, amount: 0.5 });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(renderer.relightU).not.toBe(first);
      renderer.setDebugMode('normals');
      expect(renderer.relightU.view).toBe(RELIGHT_VIEW.normals);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('SplatTileRenderer prepare failure is remembered', () => {
  const { SplatTileRenderer } = require('../scripts/engine/renderers/splat-tile-renderer.js');
  // 1D dispatch limit: ceil(count / 256) must stay <= 65535 splats-per-group.
  const TOO_MANY = 65535 * 256 + 1;

  function rendererReady() {
    const device = { queue: { writeBuffer: jest.fn() }, createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createShaderModule: () => ({}), createComputePipeline: () => ({}), createRenderPipeline: () => ({}) };
    const renderer = new SplatTileRenderer(device, 'bgra8unorm');
    // Pretend the pipelines exist; nothing here reaches a GPU call.
    renderer.blitPipeline = {};
    renderer.pipelines = {};
    renderer.keySort.pipelines = {};
    renderer.paramsBuffer = {};
    return renderer;
  }

  beforeAll(() => { global.GPUShaderStage = { COMPUTE: 4 }; });

  test('a drawable without shBuffer is prepared once across several frames', () => {
    const renderer = rendererReady();
    const prepare = jest.spyOn(renderer, 'prepare');
    const drawable = { kind: 'splat', count: 10, storageBuffer: {} };
    for (let i = 0; i < 3; i++) renderer.record({ encoder: {} }, drawable);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(renderer.drawableRes).toBeNull();
  });

  test('an oversized drawable warns once, not every frame', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const renderer = rendererReady();
      const drawable = { kind: 'splat', count: TOO_MANY, shBuffer: {}, storageBuffer: {} };
      for (let i = 0; i < 5; i++) renderer.record({ encoder: {} }, drawable);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(renderer.failedDrawable).toBe(drawable);
    } finally {
      warn.mockRestore();
    }
  });

  test('setShaders retries the failed drawable once, then it is remembered again', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const renderer = rendererReady();
      const drawable = { kind: 'splat', count: TOO_MANY, shBuffer: {}, storageBuffer: {} };
      renderer.record({ encoder: {} }, drawable);
      expect(warn).toHaveBeenCalledTimes(1);
      renderer.setShaders('blit', 'tile', 'radix');
      expect(warn).toHaveBeenCalledTimes(2);
      renderer.record({ encoder: {} }, drawable);
      renderer.record({ encoder: {} }, drawable);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });
});
