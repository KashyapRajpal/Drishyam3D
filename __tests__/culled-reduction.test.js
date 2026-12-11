import { CulledReduction, buildCullGrid } from '../scripts/engine/ordering/culled-reduction.js';
import { ReductionStage } from '../scripts/engine/ordering/reduction-stage.js';
import { NoneReduction } from '../scripts/engine/ordering/none-reduction.js';
import { extractFrustumPlanes, viewProjection, aabbInFrustum } from '../scripts/engine/ordering/spatial/frustum.js';
import { cellAABB } from '../scripts/engine/ordering/spatial/grid.js';
import { createPerspectiveMatrix, createLookAtMatrix } from '../scripts/engine/matrix.js';

global.GPUBufferUsage = {
  MAP_READ: 0x01, COPY_SRC: 0x04, COPY_DST: 0x08, UNIFORM: 0x40,
  STORAGE: 0x80, INDIRECT: 0x100,
};

/** Deterministic LCG — same style as grid.test.js. */
function makeRand(seed) {
  let s = seed;
  return () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
}

function cloud(count, half, seed = 5) {
  const rand = makeRand(seed);
  const positions = new Float32Array(count * 3);
  for (let i = 0; i < count * 3; i++) positions[i] = (rand() * 2 - 1) * half;
  return positions;
}

/** A GPU stand-in that records the calls the reduction makes. */
function fakeDevice() {
  return {
    queue: { writeBuffer: jest.fn() },
    createBuffer: jest.fn((desc) => ({ desc, destroy: jest.fn() })),
    createBindGroup: jest.fn((desc) => ({ desc })),
    createShaderModule: jest.fn(() => ({})),
    createComputePipeline: jest.fn(() => ({ getBindGroupLayout: () => ({}) })),
  };
}

function readyReduction() {
  const device = fakeDevice();
  const reduction = new CulledReduction(device);
  reduction.init();
  reduction.setShaders('// cull wgsl');
  return reduction;
}

/** Frame state for maskKeys, with an encoder that records clearBuffer and compute passes. */
function fakeFrame(device, eye, target) {
  const proj = createPerspectiveMatrix((45 * Math.PI) / 180, 1.5, 0.1, 50);
  const view = createLookAtMatrix(eye, target, [0, 1, 0]);
  const pass = { setPipeline: jest.fn(), setBindGroup: jest.fn(), dispatchWorkgroups: jest.fn(), end: jest.fn() };
  const encoder = { clearBuffer: jest.fn(), beginComputePass: jest.fn(() => pass) };
  return { device, encoder, viewMatrix: view, projectionMatrix: proj, pass };
}

/** Pre-optimisation visible count: cellAABB + aabbInFrustum per cell, summing populations. */
function referenceVisible(grid, eye, target) {
  const proj = createPerspectiveMatrix((45 * Math.PI) / 180, 1.5, 0.1, 50);
  const planes = extractFrustumPlanes(viewProjection(proj, createLookAtMatrix(eye, target, [0, 1, 0])));
  let visible = 0;
  for (let c = 0; c < grid.cellCount; c++) {
    const box = cellAABB(grid, c);
    if (aabbInFrustum(planes, box.min, box.max)) visible += grid.cellStart[c + 1] - grid.cellStart[c];
  }
  return visible;
}

describe('buildCullGrid', () => {
  test('is a GRID_DIM=16 grid with cell bounds and no splatOrder', () => {
    const grid = buildCullGrid(cloud(300, 4), 300);
    expect(grid.dim).toBe(16);
    expect(grid.cellCount).toBe(4096);
    expect(grid.bounds.length).toBe(4096 * 6);
    expect(grid).not.toHaveProperty('splatOrder');
  });
});

describe('CulledReduction.prepare', () => {
  test('works from a drawable carrying only cullGrid (no positions)', () => {
    const n = 300;
    const cullGrid = buildCullGrid(cloud(n, 4), n);
    const reduction = readyReduction();
    reduction.prepare({ kind: 'splat', count: n, cullGrid });
    expect(reduction.grid).toBe(cullGrid);
    expect(reduction.cellVisibleBuffer).not.toBeNull();
    expect(reduction.indirectBuffer).not.toBeNull();
  });

  test('falls back to building the grid from positions when there is no cullGrid', () => {
    const n = 300;
    const reduction = readyReduction();
    reduction.prepare({ kind: 'splat', count: n, positions: cloud(n, 4) });
    expect(reduction.grid.cellCount).toBe(4096);
    expect(reduction.grid.bounds.length).toBe(4096 * 6);
  });

  test('does nothing without cullGrid or positions', () => {
    const reduction = readyReduction();
    reduction.prepare({ kind: 'splat', count: 10 });
    expect(reduction.grid).toBeNull();
    expect(reduction.indirectBuffer).toBeNull();
  });

  test('indirect args are written once: vertexCount 4, instanceCount 0', () => {
    const n = 300;
    const reduction = readyReduction();
    reduction.prepare({ kind: 'splat', count: n, cullGrid: buildCullGrid(cloud(n, 4), n) });
    const indirectWrites = reduction.device.queue.writeBuffer.mock.calls.filter(([buf]) => buf === reduction.indirectBuffer);
    expect(indirectWrites).toHaveLength(1);
    expect(Array.from(indirectWrites[0][2])).toEqual([4, 0, 0, 0]);
  });
});

describe('CulledReduction.maskKeys', () => {
  test('resets instanceCount with clearBuffer before the cull pass; args are not rewritten', () => {
    const n = 300;
    const reduction = readyReduction();
    reduction.prepare({ kind: 'splat', count: n, cullGrid: buildCullGrid(cloud(n, 4), n) });
    const frame = fakeFrame(reduction.device, [0, 0, 5], [0, 0, 0]);

    const out1 = reduction.maskKeys(frame, { keyBuffer: {}, splatBuffer: {}, count: n });
    reduction.maskKeys(frame, { keyBuffer: {}, splatBuffer: {}, count: n });

    expect(out1).toBe(reduction.indirectBuffer);
    expect(frame.encoder.clearBuffer).toHaveBeenCalledTimes(2);
    expect(frame.encoder.clearBuffer).toHaveBeenCalledWith(reduction.indirectBuffer, 4, 4);
    const clearedAt = frame.encoder.clearBuffer.mock.invocationCallOrder[0];
    const passAt = frame.encoder.beginComputePass.mock.invocationCallOrder[0];
    expect(clearedAt).toBeLessThan(passAt);
    const indirectWrites = reduction.device.queue.writeBuffer.mock.calls.filter(([buf]) => buf === reduction.indirectBuffer);
    expect(indirectWrites).toHaveLength(1);
  });

  test('visibleCount is -1 before any frame, equals the reference count after one, and resets on prepare', () => {
    const n = 800;
    const positions = cloud(n, 8, 21);
    const cullGrid = buildCullGrid(positions, n);
    const reduction = readyReduction();
    reduction.prepare({ kind: 'splat', count: n, cullGrid });
    expect(reduction.visibleCount).toBe(-1);

    const eye = [0, 0, 20];
    const target = [0, 0, 0];
    reduction.maskKeys(fakeFrame(reduction.device, eye, target), { keyBuffer: {}, splatBuffer: {}, count: n });
    expect(reduction.visibleCount).toBe(referenceVisible(cullGrid, eye, target));

    reduction.prepare({ kind: 'splat', count: n, cullGrid });
    expect(reduction.visibleCount).toBe(-1);
  });

  test('visibleCount matches the reference across a sweep of camera poses', () => {
    const n = 800;
    const cullGrid = buildCullGrid(cloud(n, 8, 33), n);
    const reduction = readyReduction();
    reduction.prepare({ kind: 'splat', count: n, cullGrid });
    const rand = makeRand(17);
    for (let k = 0; k < 40; k++) {
      const eye = [rand() * 24 - 12, rand() * 24 - 12, rand() * 24 - 12];
      const target = [rand() * 4 - 2, rand() * 4 - 2, rand() * 4 - 2];
      reduction.maskKeys(fakeFrame(reduction.device, eye, target), { keyBuffer: {}, splatBuffer: {}, count: n });
      expect(reduction.visibleCount).toBe(referenceVisible(cullGrid, eye, target));
    }
  });
});

describe('ReductionStage visibleCount default', () => {
  test('passthrough reductions report -1 (not culling)', () => {
    expect(new ReductionStage({}).visibleCount).toBe(-1);
    expect(new NoneReduction({}).visibleCount).toBe(-1);
  });
});
