import { SplatRenderer } from '../scripts/engine/renderers/splat-renderer.js';
import { createLookAtMatrix, createPerspectiveMatrix } from '../scripts/engine/matrix.js';

// WebGPU constants are browser globals; stub them as the other GPU tests do.
beforeEach(() => {
  global.GPUBufferUsage = {
    MAP_READ: 0x01, COPY_SRC: 0x04, COPY_DST: 0x08, UNIFORM: 0x40,
    STORAGE: 0x80, INDIRECT: 0x100, QUERY_RESOLVE: 0x200,
  };
  global.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
});

/** Deterministic LCG, same style as radix-sort.test.js. */
function makeRand(seed = 3) {
  let s = seed;
  return () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
}

/**
 * Fake device. Pipelines remember their entry point so a dispatch can be
 * attributed (sort vs reduce); buffers and bind groups are inert records.
 */
function makeDevice() {
  const pipeline = (entryPoint) => ({ entryPoint, getBindGroupLayout: () => ({}) });
  return {
    createShaderModule: () => ({}),
    createComputePipeline: ({ compute }) => pipeline(compute.entryPoint),
    createRenderPipeline: () => pipeline('render'),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createBindGroup: ({ entries }) => ({ entries }),
    createBuffer: ({ size, usage }) => ({ size, usage, destroy: jest.fn() }),
    queue: { writeBuffer: jest.fn() },
  };
}

/** Encoder that appends every dispatch and draw to `log`. */
function makeEncoder(log) {
  const pass = () => ({
    setPipeline(p) { this.pipeline = p; },
    setBindGroup() {},
    dispatchWorkgroups() { log.push({ type: 'dispatch', entryPoint: this.pipeline.entryPoint }); },
    draw(vertexCount, instanceCount) { log.push({ type: 'draw', vertexCount, instanceCount }); },
    drawIndirect(buffer, offset) { log.push({ type: 'drawIndirect', buffer, offset }); },
    end() {},
  });
  return {
    beginComputePass: pass,
    beginRenderPass: pass,
    clearBuffer() { log.push({ type: 'clearBuffer' }); },
  };
}

const dispatches = (log) => log.filter((e) => e.type === 'dispatch');
const draws = (log) => log.filter((e) => e.type === 'draw' || e.type === 'drawIndirect');

function makeDrawable(count = 400) {
  const rand = makeRand();
  const positions = new Float32Array(count * 3);
  // Spread over [-10, 10]^3 so the frustum culls some cells and keeps others.
  for (let i = 0; i < positions.length; i++) positions[i] = (rand() - 0.5) * 20;
  return {
    kind: 'splat',
    count,
    positions,
    storageBuffer: { id: 'storage' },
    shBuffer: { id: 'sh' },
    shDegree: 0,
  };
}

const PROJ = createPerspectiveMatrix(45 * Math.PI / 180, 800 / 600, 0.1, 100);
const VIEW = createLookAtMatrix([0, 0, 10], [0, 0, 0], [0, 1, 0]);
const VIEW_MOVED = createLookAtMatrix([3, 1, 12], [0, 0, 0], [0, 1, 0]);

/** Index of the first element of `m` that passes `pred`; the fixtures must have one. */
function indexWhere(m, pred) {
  const i = Array.from(m).findIndex(pred);
  expect(i).toBeGreaterThanOrEqual(0);
  return i;
}

describe.each(['culled', 'none'])('SplatRenderer ordering cache — %s reduction', (reduction) => {
  let device;
  let renderer;
  let drawable;

  /** Record one frame and return its encoder log. */
  function frame({ view = VIEW, proj = PROJ, target = drawable } = {}) {
    const log = [];
    renderer.record({
      device,
      encoder: makeEncoder(log),
      targetView: {},
      camera: null,
      viewMatrix: view,
      projectionMatrix: proj,
      width: 800,
      height: 600,
    }, target);
    return log;
  }

  beforeEach(() => {
    device = makeDevice();
    renderer = new SplatRenderer(device, 'bgra8unorm');
    renderer.init();
    renderer.setShaders('splat', 'sort', 'cull', 'radix');
    renderer.setReduction(reduction);
    drawable = makeDrawable();
    renderer.prepare(drawable);
  });

  test('the first frame runs the ordering dispatches', () => {
    expect(dispatches(frame())).not.toHaveLength(0);
  });

  test('an identical next frame issues no ordering dispatches and still draws', () => {
    const firstDraw = draws(frame())[0];

    // Copies, not the same objects: the scene builds fresh matrices every frame.
    const second = frame({ view: Float32Array.from(VIEW), proj: Float32Array.from(PROJ) });

    expect(dispatches(second)).toHaveLength(0);
    expect(draws(second)).toHaveLength(1);
    if (reduction === 'culled') {
      // Indirect args persist on the GPU; the draw must reuse the same buffer.
      expect(draws(second)[0].type).toBe('drawIndirect');
      expect(draws(second)[0].buffer).toBe(firstDraw.buffer);
    } else {
      expect(draws(second)[0]).toMatchObject({ type: 'draw', vertexCount: 4, instanceCount: drawable.count });
    }
  });

  test('a static run of frames only sorts once', () => {
    const counts = [0, 1, 2, 3].map(() => dispatches(frame()).length);
    expect(counts[0]).toBeGreaterThan(0);
    expect(counts.slice(1)).toEqual([0, 0, 0]);
  });

  test('a changed view re-sorts with the same dispatch sequence', () => {
    const first = dispatches(frame());
    const moved = dispatches(frame({ view: VIEW_MOVED }));
    expect(moved.length).toBeGreaterThan(0);
    expect(moved.map((d) => d.entryPoint)).toEqual(first.map((d) => d.entryPoint));
  });

  test('a changed projection re-sorts', () => {
    frame();
    const wider = createPerspectiveMatrix(70 * Math.PI / 180, 800 / 600, 0.1, 100);
    expect(dispatches(frame({ proj: wider })).length).toBeGreaterThan(0);
  });

  test('a one-ulp change to a view element re-sorts (Float64 bit-exact compare)', () => {
    frame();
    const i = indexWhere(VIEW, (v) => v !== 0);
    const nudged = Float64Array.from(VIEW);
    const probe = new Float64Array(1);
    const bits = new BigUint64Array(probe.buffer);
    probe[0] = nudged[i];
    bits[0] += 1n; // next representable double
    nudged[i] = probe[0];
    expect(nudged[i]).not.toBe(VIEW[i]);
    expect(dispatches(frame({ view: nudged })).length).toBeGreaterThan(0);
  });

  test('a one-ulp change to a Float32 projection element re-sorts', () => {
    frame();
    const i = indexWhere(PROJ, (v) => v !== 0);
    const nudged = Float32Array.from(PROJ);
    new Uint32Array(nudged.buffer)[i] += 1; // next representable float
    expect(nudged[i]).not.toBe(PROJ[i]);
    expect(dispatches(frame({ proj: nudged })).length).toBeGreaterThan(0);
  });

  test('-0 versus +0 in the view matrix re-sorts', () => {
    const zeroed = Float64Array.from(VIEW);
    const i = indexWhere(zeroed, (v) => v === 0);
    zeroed[i] = 0;
    frame({ view: zeroed });
    const flipped = Float64Array.from(zeroed);
    flipped[i] = -0;
    expect(Object.is(flipped[i], -0)).toBe(true);
    expect(dispatches(frame({ view: flipped })).length).toBeGreaterThan(0);
  });

  test('a different drawable re-sorts', () => {
    frame();
    const other = makeDrawable(400);
    renderer.prepare(other);
    expect(dispatches(frame({ target: other })).length).toBeGreaterThan(0);
  });

  test('preparing the same drawable again (buffer rebuild) re-sorts', () => {
    frame();
    renderer.prepare(drawable);
    expect(dispatches(frame()).length).toBeGreaterThan(0);
  });

  test('explicit invalidateOrder() re-sorts with identical inputs', () => {
    frame();
    renderer.invalidateOrder();
    expect(dispatches(frame()).length).toBeGreaterThan(0);
  });

  test('switching reduction re-sorts with identical matrices', () => {
    frame();
    renderer.setReduction(reduction === 'culled' ? 'none' : 'culled');
    expect(dispatches(frame()).length).toBeGreaterThan(0);
  });

  test('a changed sort backend re-sorts', () => {
    frame();
    const stub = {
      name: 'stub',
      indexBuffer: renderer.radixSort.indexBuffer,
      run: jest.fn(() => ({ indexBuffer: null, count: drawable.count, indirect: null })),
    };
    renderer.sortBackend = stub;
    frame();
    expect(stub.run).toHaveBeenCalledTimes(1);
    frame();
    expect(stub.run).toHaveBeenCalledTimes(1);
  });

  test('releaseDrawable drops the cache so a later frame re-sorts', () => {
    frame();
    renderer.releaseDrawable(drawable);
    drawable = makeDrawable();
    renderer.prepare(drawable);
    expect(dispatches(frame()).length).toBeGreaterThan(0);
  });

  test('a skipped frame keeps the visible count from the run that filled it', () => {
    frame();
    const visible = renderer.getReductionInfo().visible;
    frame({ view: Float32Array.from(VIEW) });
    expect(renderer.getReductionInfo().visible).toBe(visible);
    if (reduction === 'culled') {
      expect(visible).toBeGreaterThan(0);
      expect(visible).toBeLessThan(drawable.count);
    } else {
      expect(visible).toBe(-1); // not culling: all splats visible
    }
  });
});

describe('SplatRenderer ordering cache — culled reduction', () => {
  test('the cull dispatches and their clearBuffer reset are skipped on a static frame', () => {
    const device = makeDevice();
    const renderer = new SplatRenderer(device, 'bgra8unorm');
    renderer.init();
    renderer.setShaders('splat', 'sort', 'cull', 'radix');
    renderer.setReduction('culled');
    const drawable = makeDrawable();
    renderer.prepare(drawable);
    const run = (view) => {
      const log = [];
      renderer.record({
        device, encoder: makeEncoder(log), targetView: {}, camera: null,
        viewMatrix: view, projectionMatrix: PROJ, width: 800, height: 600,
      }, drawable);
      return log;
    };

    const first = run(VIEW);
    expect(dispatches(first).map((d) => d.entryPoint)).toEqual(
      expect.arrayContaining(['compute_keys', 'cull_cells', 'apply_cull', 'encode_keys']),
    );
    expect(first.filter((e) => e.type === 'clearBuffer')).toHaveLength(1);

    const second = run(Float32Array.from(VIEW));
    expect(second.filter((e) => e.type === 'clearBuffer')).toHaveLength(0);
    expect(dispatches(second)).toHaveLength(0);
    expect(draws(second)[0].type).toBe('drawIndirect');
  });

  test('a changed view runs the cull again', () => {
    const device = makeDevice();
    const renderer = new SplatRenderer(device, 'bgra8unorm');
    renderer.init();
    renderer.setShaders('splat', 'sort', 'cull', 'radix');
    renderer.setReduction('culled');
    const drawable = makeDrawable();
    renderer.prepare(drawable);
    const log = [];
    renderer.record({
      device, encoder: makeEncoder(log), targetView: {}, camera: null,
      viewMatrix: VIEW, projectionMatrix: PROJ, width: 800, height: 600,
    }, drawable);
    log.length = 0;
    renderer.record({
      device, encoder: makeEncoder(log), targetView: {}, camera: null,
      viewMatrix: VIEW_MOVED, projectionMatrix: PROJ, width: 800, height: 600,
    }, drawable);
    expect(dispatches(log).map((d) => d.entryPoint)).toContain('apply_cull');
  });
});
