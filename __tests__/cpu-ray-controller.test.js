import { createCpuRayController } from '../scripts/engine/raytracing/cpu/cpu-ray-controller.js';

function createMockWorker() {
  return {
    postMessage: jest.fn(),
    terminate: jest.fn(),
    onmessage: null,
    onerror: null,
    onmessageerror: null,
    emit(data) { this.onmessage?.({ data }); },
  };
}

function setup() {
  const worker = createMockWorker();
  const presentTile = jest.fn();
  const onStats = jest.fn();
  const onError = jest.fn();
  const controller = createCpuRayController({ workerFactory: () => worker, presentTile, onStats, onError });
  return { worker, presentTile, onStats, onError, controller };
}

describe('CPU ray controller', () => {
  test('orders init, ready, render, and progressive pass messages', () => {
    const { worker, controller, onStats } = setup();
    const generation = controller.initialize({ name: 'scene' }, { name: 'acceleration' }, { maxBounces: 2 });
    controller.render({ width: 64, height: 32, cameraFrame: { eye: [0,0,1] } });
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    expect(worker.postMessage.mock.calls[0][0]).toMatchObject({ type: 'init', generation });
    worker.emit({ type: 'ready', generation });
    expect(worker.postMessage.mock.calls[1][0]).toMatchObject({
      type: 'render', generation, passIndex: 0, width: 64, height: 32, tileSize: 32,
    });
    worker.emit({ type: 'pass-complete', generation, spp: 1, elapsedMs: 20, rays: 1000 });
    expect(onStats).toHaveBeenCalledWith(expect.objectContaining({ spp: 1, raysPerSecond: 50000 }));
    expect(worker.postMessage.mock.calls[2][0]).toMatchObject({ type: 'render', passIndex: 1 });
  });

  test('rejects stale tiles after a generation reset', () => {
    const { worker, controller, presentTile } = setup();
    const oldGeneration = controller.initialize({}, {}, {});
    controller.render({ width: 1, height: 1, cameraFrame: {} });
    const nextGeneration = controller.initialize({}, {}, {});
    worker.emit({ type: 'tile', generation: oldGeneration, rgbaBuffer: new ArrayBuffer(4) });
    expect(presentTile).not.toHaveBeenCalled();
    worker.emit({ type: 'tile', generation: nextGeneration, rgbaBuffer: new ArrayBuffer(4) });
    expect(presentTile).toHaveBeenCalledTimes(1);
    expect(worker.postMessage.mock.calls.some(([message]) => message.type === 'cancel')).toBe(true);
  });

  test('forwards worker errors and stops requesting passes', () => {
    const { worker, controller, onError } = setup();
    const generation = controller.initialize({}, {}, {});
    controller.render({ width: 1, height: 1, cameraFrame: {} });
    worker.emit({ type: 'ready', generation });
    worker.emit({ type: 'error', generation, message: 'trace failed' });
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'trace failed' }));
    const callCount = worker.postMessage.mock.calls.length;
    worker.emit({ type: 'pass-complete', generation, spp: 1, elapsedMs: 1, rays: 1 });
    expect(worker.postMessage).toHaveBeenCalledTimes(callCount);
  });

  test('instance updates advance generation and preserve BLAS-owned state', () => {
    const { worker, controller } = setup();
    const firstGeneration = controller.initialize(
      { instances: ['old'] }, { blases: ['shared'], tlas: 'old-tlas' }, {},
    );
    controller.render({ width: 1, height: 1, cameraFrame: {} });
    const nextGeneration = controller.updateInstances(['new'], 'new-tlas', 3);
    expect(nextGeneration).toBe(firstGeneration + 1);
    expect(worker.postMessage.mock.calls.at(-1)[0]).toEqual({
      type: 'update-instances', generation: nextGeneration,
      instances: ['new'], tlas: 'new-tlas', instanceRevision: 3,
    });
    worker.emit({ type: 'ready', generation: nextGeneration });
    expect(worker.postMessage.mock.calls.at(-1)[0]).toMatchObject({
      type: 'render', generation: nextGeneration, passIndex: 0,
    });
  });

  test('pause/resume resets partial accumulation and destroy is idempotent', () => {
    const { worker, controller } = setup();
    const firstGeneration = controller.initialize({}, {}, {});
    controller.render({ width: 1, height: 1, cameraFrame: {} });
    worker.emit({ type: 'ready', generation: firstGeneration });
    controller.pause();
    controller.resume();
    expect(controller.getGeneration()).toBe(firstGeneration + 1);
    expect(worker.postMessage.mock.calls.filter(([message]) => message.type === 'init')).toHaveLength(2);
    controller.destroy();
    controller.destroy();
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(worker.postMessage.mock.calls.filter(([message]) => message.type === 'destroy')).toHaveLength(1);
  });
});

describe('CPU ray controller sample cap', () => {
  function startRendering(options = {}) {
    const harness = setup();
    const generation = harness.controller.initialize({}, {}, options);
    harness.controller.render({ width: 1, height: 1, cameraFrame: {} });
    harness.worker.emit({ type: 'ready', generation });
    return { ...harness, generation };
  }

  const renderPosts = (worker) => worker.postMessage.mock.calls.filter(([message]) => message.type === 'render');

  test('passes maxSamples with each render and stops requesting passes at the cap', () => {
    const { worker, controller, generation } = startRendering({ maxSamples: 2 });
    worker.emit({ type: 'pass-complete', generation, spp: 1, elapsedMs: 1, rays: 1 });
    worker.emit({ type: 'pass-complete', generation, spp: 2, elapsedMs: 1, rays: 1 });

    const renders = renderPosts(worker);
    expect(renders).toHaveLength(2);
    expect(renders.map(([message]) => message)).toEqual([
      expect.objectContaining({ passIndex: 0, maxSamples: 2 }),
      expect.objectContaining({ passIndex: 1, maxSamples: 2 }),
    ]);
    expect(controller.getStats()).toMatchObject({ spp: 2, sppCap: 2 });
  });

  test('defaults the cap to 100000 when initialize settings omit it', () => {
    const { controller } = startRendering({});
    expect(controller.getStats().sppCap).toBe(100000);
  });

  test('raising the cap on an idle capped controller requests the next pass without re-initializing', () => {
    const { worker, controller, generation } = startRendering({ maxSamples: 1 });
    worker.emit({ type: 'pass-complete', generation, spp: 1, elapsedMs: 1, rays: 1 });
    const initsBefore = worker.postMessage.mock.calls.filter(([message]) => message.type === 'init').length;
    expect(renderPosts(worker)).toHaveLength(1);

    controller.setSampleCap(3);
    const renders = renderPosts(worker);
    expect(renders).toHaveLength(2);
    expect(renders[1][0]).toMatchObject({ passIndex: 1, maxSamples: 3 });
    expect(worker.postMessage.mock.calls.filter(([message]) => message.type === 'init')).toHaveLength(initsBefore);
    expect(controller.getStats().sppCap).toBe(3);
  });

  test('raising the cap during an in-flight pass does not post a second render', () => {
    const { worker, controller } = startRendering({ maxSamples: 2 });
    controller.setSampleCap(10);
    expect(renderPosts(worker)).toHaveLength(1);
  });

  test('lowering the cap never cancels or re-initializes the worker', () => {
    const { worker, controller, generation } = startRendering({ maxSamples: 10 });
    controller.setSampleCap(1);
    worker.emit({ type: 'pass-complete', generation, spp: 1, elapsedMs: 1, rays: 1 });
    expect(renderPosts(worker)).toHaveLength(1);
    expect(worker.postMessage.mock.calls.some(([message]) => message.type === 'cancel')).toBe(false);
    expect(worker.postMessage.mock.calls.filter(([message]) => message.type === 'init')).toHaveLength(1);
  });

  test('reset after a cap change keeps the latest cap', () => {
    const { worker, controller, generation } = startRendering({ maxSamples: 5 });
    controller.setSampleCap(7);
    controller.reset({ width: 1, height: 1, cameraFrame: {} });
    const initMessage = worker.postMessage.mock.calls.filter(([message]) => message.type === 'init').at(-1)[0];
    expect(initMessage.settings).toMatchObject({ maxSamples: 7 });
    expect(generation).toBeLessThan(controller.getGeneration());
  });
});
