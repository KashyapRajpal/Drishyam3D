// The raster drawable the fake scene currently holds (what loadGeometry installed).
const mockRaster = { current: null };

// Stands in for the Worker client: the real one uses import.meta, which Jest cannot parse.
const mockSplatLoader = { load: jest.fn(), destroy: jest.fn() };
jest.mock('../scripts/engine/splat-loader-client.js', () => ({
  getSharedSplatLoader: () => mockSplatLoader,
}));

const mockScene = {
  loadGeometry: jest.fn((drawable) => { mockRaster.current = drawable; }),
  getRasterDrawable: jest.fn(() => mockRaster.current),
  updatePipeline: jest.fn(),
  updateUserScript: jest.fn(),
  setRayTracingShader: jest.fn(() => true),
  setHybridShaders: jest.fn(() => true),
  setHybridShadowShader: jest.fn(() => true),
  setHybridLight: jest.fn(),
  setRenderMode: jest.fn(),
  setSplatRelight: jest.fn(),
  setPostEffectSources: jest.fn(),
  setPostEffects: jest.fn(),
  getPostEffectCatalog: jest.fn(() => []),
  setRayTracingSettings: jest.fn(),
  resetRayAccumulation: jest.fn(),
  loadRayGeometry: jest.fn(),
  updateRayTlasAndInstances: jest.fn(),
  getRenderMode: jest.fn(() => 'raster'),
  readRayAccumulation: jest.fn(),
  readRayDiagnostics: jest.fn(),
  start: jest.fn(),
  getStats: jest.fn(() => ({ backend: 'webgpu', fps: 60 })),
  destroy: jest.fn(),
};

jest.mock('../scripts/engine/webgpu-scene.js', () => ({
  createWebGPUScene: jest.fn(() => mockScene),
}));

const mockInitWebGPU = jest.fn();
const mockCreateRenderPipeline = jest.fn();
const mockCreateVertexBuffer = jest.fn(() => ({ kind: 'vb' }));
const mockCreateIndexBuffer = jest.fn(() => ({ kind: 'ib' }));
const mockCreateTextureFromUrl = jest.fn(async () => ({ kind: 'tex' }));

jest.mock('../scripts/engine/webgpu-helpers.js', () => ({
  ...jest.requireActual('../scripts/engine/webgpu-helpers.js'),
  initWebGPU: (...args) => mockInitWebGPU(...args),
  createRenderPipeline: (...args) => mockCreateRenderPipeline(...args),
  createVertexBuffer: (...args) => mockCreateVertexBuffer(...args),
  createIndexBuffer: (...args) => mockCreateIndexBuffer(...args),
  createTextureFromUrl: (...args) => mockCreateTextureFromUrl(...args),
}));

import { initWebGPUEngine, createWebGPUGeometryFactory } from '../scripts/engine/webgpu-facade.js';
import { shCoeffCount, mirrorPackedSplatsY, mirrorShCoeffsY } from '../scripts/engine/splat-helpers.js';

describe('WebGPU Facade', () => {
  const fakeDevice = { id: 'device', destroy: jest.fn() };
  const fakeContext = { id: 'context' };
  const fakeCanvas = {
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    clientWidth: 800,
    clientHeight: 600,
    width: 800,
    height: 600,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockInitWebGPU.mockResolvedValue({
      device: fakeDevice,
      context: fakeContext,
      format: 'bgra8unorm',
    });
    mockCreateRenderPipeline.mockReturnValue({ id: 'pipeline' });
  });

  test('returns null and reports error when canvas is missing', async () => {
    const onError = jest.fn();
    const result = await initWebGPUEngine({
      canvas: null,
      shaderSources: { wgsl: 'shader' },
      scriptSource: 'function init(){}\nfunction update(){}',
      onError,
    });

    expect(result).toBeNull();
    expect(onError).toHaveBeenCalled();
  });

  test('initializes engine and starts scene with valid WGSL/script', async () => {
    const result = await initWebGPUEngine({
      canvas: fakeCanvas,
      shaderSources: { wgsl: '@vertex fn vs_main() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }\n@fragment fn fs_main() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }' },
      scriptSource: 'function init(){}\nfunction update(){}',
      onError: jest.fn(),
    });

    expect(result).toBeTruthy();
    expect(mockScene.loadGeometry).toHaveBeenCalled();
    expect(mockScene.start).toHaveBeenCalled();
    expect(typeof result.setShaders).toBe('function');
    expect(typeof result.setScriptSource).toBe('function');
  });

  test('returns null when WGSL source is missing', async () => {
    const onError = jest.fn();
    const result = await initWebGPUEngine({
      canvas: fakeCanvas,
      shaderSources: {},
      scriptSource: 'function init(){}\nfunction update(){}',
      onError,
    });

    expect(result).toBeNull();
    expect(onError).toHaveBeenCalled();
  });

  test('createWebGPUGeometryFactory textured shape falls back when texture load fails', async () => {
    mockCreateTextureFromUrl.mockRejectedValueOnce(new Error('texture fail'));
    const factory = createWebGPUGeometryFactory(fakeDevice, 'https://example.com/tex.png');

    const drawable = await factory.createTexturedCube();

    expect(drawable).toBeTruthy();
    expect(drawable.texture).toBeNull();
    expect(drawable.vertexCount).toBeGreaterThan(0);
  });

  test('loads Cornell Box, exposes GPU mode controls, and retains BLASes for transform revisions', async () => {
    const result = await initWebGPUEngine({
      canvas: fakeCanvas,
      shaderSources: { wgsl: 'mesh shader', raytraceWgsl: 'ray shader' },
      scriptSource: 'function init(){}\nfunction update(){}',
      onError: jest.fn(),
    });
    expect(mockScene.setRayTracingShader).toHaveBeenCalledWith('ray shader');
    expect(result.getCapabilities()['raytrace-gpu']).toEqual({ available: true, reason: undefined });

    const first = result.loadCornellBox();
    expect(first).toMatchObject({ kind: 'raytrace', revisions: { geometryRevision: 0, instanceRevision: 0 } });
    expect(mockScene.loadRayGeometry).toHaveBeenCalledWith(first);
    const firstBlases = first.acceleration.blases;
    expect(result.loadRayScene(first.scene)).toBe(first);
    expect(mockScene.resetRayAccumulation).not.toHaveBeenCalled();
    const updated = result.loadRayScene(first.scene, { revisions: { instanceRevision: 1 } });
    expect(updated).toBe(first);
    expect(updated.acceleration.blases[0]).toBe(firstBlases[0]);
    expect(mockScene.updateRayTlasAndInstances).toHaveBeenCalledWith(
      first,
      first.packedScene,
      expect.objectContaining({ nodeByteLength: expect.any(Number), instanceByteLength: expect.any(Number) }),
    );

    await expect(result.setRenderMode('raytrace-gpu')).resolves.toBe('raytrace-gpu');
    expect(mockScene.setRenderMode).toHaveBeenCalledWith('raytrace-gpu');
    result.setRayTracingSettings({ maxBounces: 3 });
    result.resetAccumulation();
    expect(mockScene.setRayTracingSettings).toHaveBeenCalledWith({ maxBounces: 3 });
    expect(mockScene.resetRayAccumulation).toHaveBeenCalled();
  });

  test('reports GPU ray tracing unavailable when its shader was not supplied', async () => {
    const result = await initWebGPUEngine({
      canvas: fakeCanvas,
      shaderSources: { wgsl: 'mesh shader' },
      scriptSource: 'function init(){}\nfunction update(){}',
      onError: jest.fn(),
    });
    expect(result.getCapabilities()['raytrace-gpu']).toMatchObject({ available: false });
    expect(result.getCapabilities()['raytrace-gpu'].reason).toMatch(/shader is unavailable/);
  });

  test('registers hybrid shaders, light controls, and capability state', async () => {
    const result = await initWebGPUEngine({
      canvas: fakeCanvas,
      shaderSources: {
        wgsl: 'mesh shader',
        hybridGbufferWgsl: 'gbuffer shader',
        hybridCompositeWgsl: 'composite shader',
        hybridShadowWgsl: 'shadow shader',
      },
      scriptSource: 'function init(){}\nfunction update(){}',
      onError: jest.fn(),
    });
    expect(mockScene.setHybridShaders).toHaveBeenCalledWith('gbuffer shader', 'composite shader');
    expect(mockScene.setHybridShadowShader).toHaveBeenCalledWith('shadow shader');
    expect(result.getCapabilities()['hybrid-shadows']).toEqual({ available: true, reason: undefined });
    result.setLight({ type: 'directional', direction: [0, -1, 0] });
    expect(mockScene.setHybridLight).toHaveBeenCalledWith({ type: 'directional', direction: [0, -1, 0] });
  });

  test('setSplatRelight merges over the defaults before reaching the scene', async () => {
    const result = await initWebGPUEngine({
      canvas: fakeCanvas,
      shaderSources: { wgsl: 'mesh shader' },
      scriptSource: 'function init(){}\nfunction update(){}',
      onError: jest.fn(),
    });
    result.setSplatRelight({ enabled: true, ambient: -5, light: { type: 'point', position: [1, 2, 3] } });
    const sent = mockScene.setSplatRelight.mock.calls[0][0];
    expect(sent.enabled).toBe(true);
    expect(sent.ambient).toBe(0); // negative clamps to 0
    expect(sent.amount).toBe(1);
    expect(sent.light).toMatchObject({ type: 'point', position: [1, 2, 3] });
    result.setSplatRelight();
    expect(mockScene.setSplatRelight.mock.calls[1][0].enabled).toBe(false);
  });

  test('threads powerPreference to initWebGPU and exposes the normalized value', async () => {
    const result = await initWebGPUEngine({
      canvas: fakeCanvas,
      shaderSources: { wgsl: 'mesh shader' },
      scriptSource: 'function init(){}\nfunction update(){}',
      onError: jest.fn(),
      powerPreference: 'low-power',
    });

    expect(mockInitWebGPU).toHaveBeenCalledWith(fakeCanvas, { powerPreference: 'low-power' });
    expect(result.powerPreference).toBe('low-power');
  });

  test('defaults to high-performance and normalizes invalid values', async () => {
    const defaulted = await initWebGPUEngine({
      canvas: fakeCanvas,
      shaderSources: { wgsl: 'mesh shader' },
      scriptSource: 'function init(){}\nfunction update(){}',
      onError: jest.fn(),
    });
    expect(mockInitWebGPU).toHaveBeenLastCalledWith(fakeCanvas, { powerPreference: 'high-performance' });
    expect(defaulted.powerPreference).toBe('high-performance');

    const invalid = await initWebGPUEngine({
      canvas: fakeCanvas,
      shaderSources: { wgsl: 'mesh shader' },
      scriptSource: 'function init(){}\nfunction update(){}',
      onError: jest.fn(),
      powerPreference: 'bogus',
    });
    expect(mockInitWebGPU).toHaveBeenLastCalledWith(fakeCanvas, { powerPreference: 'high-performance' });
    expect(invalid.powerPreference).toBe('high-performance');
  });

  test('exposes adapterInfo and a formatted adapterLabel', async () => {
    const adapterInfo = { vendor: 'amd', architecture: 'rdna-1', device: '', description: '' };
    mockInitWebGPU.mockResolvedValueOnce({ device: fakeDevice, context: fakeContext, format: 'bgra8unorm', adapterInfo });

    const result = await initWebGPUEngine({
      canvas: fakeCanvas,
      shaderSources: { wgsl: 'mesh shader' },
      scriptSource: 'function init(){}\nfunction update(){}',
      onError: jest.fn(),
    });

    expect(result.adapterInfo).toEqual(adapterInfo);
    expect(result.adapterLabel).toBe('AMD rdna-1');
  });

  test('getStats merges the adapter label into the scene stats', async () => {
    mockInitWebGPU.mockResolvedValueOnce({
      device: fakeDevice,
      context: fakeContext,
      format: 'bgra8unorm',
      adapterInfo: { vendor: 'intel', architecture: 'gen-9', device: '', description: '' },
    });
    const result = await initWebGPUEngine({
      canvas: fakeCanvas,
      shaderSources: { wgsl: 'mesh shader' },
      scriptSource: 'function init(){}\nfunction update(){}',
      onError: jest.fn(),
    });

    expect(result.getStats()).toEqual({ backend: 'webgpu', fps: 60, adapter: 'Intel gen-9' });
  });

  test('getStats still reports the adapter when the scene returns nothing', async () => {
    const result = await initWebGPUEngine({
      canvas: fakeCanvas,
      shaderSources: { wgsl: 'mesh shader' },
      scriptSource: 'function init(){}\nfunction update(){}',
      onError: jest.fn(),
    });
    mockScene.getStats.mockReturnValueOnce(undefined);

    expect(result.getStats()).toEqual({ adapter: 'Unknown GPU' });
  });
});

/**
 * Fake GPUDevice whose buffers hold real bytes: writeBuffer and copyBufferToBuffer
 * move data, and mapAsync resolves with what the staging buffer received. With
 * `holdMaps`, mapAsync stays pending until `releaseMaps()` (to race a readback).
 */
function createFakeGpu() {
  const pendingMaps = [];
  const device = {
    limits: { maxStorageBufferBindingSize: 1 << 30, maxBufferSize: 1 << 30 },
    holdMaps: false,
    destroy: jest.fn(),
    releaseMaps: () => pendingMaps.splice(0).forEach((resolve) => resolve()),
    createBuffer: jest.fn(({ size }) => {
      const bytes = new Uint8Array(size);
      return {
        size,
        bytes,
        destroy: jest.fn(),
        unmap: jest.fn(),
        getMappedRange: () => bytes.buffer,
        mapAsync: jest.fn(() => new Promise((resolve) => {
          if (device.holdMaps) pendingMaps.push(resolve);
          else resolve();
        })),
      };
    }),
    createCommandEncoder: jest.fn(() => {
      const copies = [];
      return {
        copyBufferToBuffer: (src, srcOffset, dst, dstOffset, byteLength) => copies.push(() => {
          dst.bytes.set(src.bytes.subarray(srcOffset, srcOffset + byteLength), dstOffset);
        }),
        finish: () => copies,
      };
    }),
    queue: {
      writeBuffer: jest.fn((buffer, offset, data) => {
        buffer.bytes.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), offset);
      }),
      submit: jest.fn((commands) => commands.forEach((copies) => copies.forEach((copy) => copy()))),
    },
  };
  return device;
}

function readFloats(buffer) {
  return new Float32Array(buffer.bytes.buffer.slice(0, buffer.size));
}

/** A parsed-and-packed cloud as the splat loader client would return it. */
function makeSplatPayload(count, shDegree = 0, seed = 1) {
  const packed = new Float32Array(count * 16);
  for (let i = 0; i < packed.length; i++) packed[i] = Math.sin((i + seed) * 0.37) * 3 + 0.5;
  const shCoeffs = shDegree > 0
    ? Float32Array.from({ length: count * shCoeffCount(shDegree) * 3 }, (_, i) => Math.cos(i * 0.21 + seed))
    : null;
  return {
    packed,
    positions: Float32Array.from({ length: count * 3 }, (_, i) => Math.sin(i * 0.9 + seed)),
    shCoeffs,
    shDegree,
    count,
    bounds: { center: [0, 0, 0], radius: 1 },
    sourceTransform: { center: [1, 2, 3], radius: 4 },
  };
}

describe('WebGPU facade splat flip and teardown', () => {
  const canvas = { addEventListener: jest.fn(), removeEventListener: jest.fn(), clientWidth: 800, clientHeight: 600, width: 800, height: 600 };
  const scriptSource = 'function init(){}\nfunction update(){}';
  const shaderSources = { wgsl: 'mesh shader' };

  beforeAll(() => {
    global.GPUBufferUsage = { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, STORAGE: 128 };
    global.GPUMapMode = { READ: 1 };
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockRaster.current = null;
    mockSplatLoader.load.mockReset();
  });

  async function bootWithGpu(gpu) {
    mockInitWebGPU.mockResolvedValueOnce({ device: gpu, context: { id: 'context' }, format: 'bgra8unorm' });
    return initWebGPUEngine({ canvas, shaderSources, scriptSource, onError: jest.fn() });
  }

  test('flipping twice restores the original packed and SH data', async () => {
    const gpu = createFakeGpu();
    const engine = await bootWithGpu(gpu);
    const payload = makeSplatPayload(5, 1);
    const original = payload.packed.slice();
    const originalSh = payload.shCoeffs.slice();
    mockSplatLoader.load.mockResolvedValueOnce(payload);

    const loaded = await engine.loadSplats(new ArrayBuffer(8), { flipY: false });
    expect(mockScene.getRasterDrawable()).toBe(loaded);

    const flipped = await engine.setSplatFlipY(true);
    const expectedPacked = original.slice();
    mirrorPackedSplatsY(expectedPacked, 5);
    const expectedSh = originalSh.slice();
    mirrorShCoeffsY(expectedSh, 5, 1);
    expect(flipped).not.toBe(loaded);
    expect(mockScene.getRasterDrawable()).toBe(flipped);
    expect(readFloats(flipped.storageBuffer)).toEqual(expectedPacked);
    expect(readFloats(flipped.shBuffer)).toEqual(expectedSh);
    expect(flipped.bounds).toEqual(payload.bounds);
    expect(flipped.sourceTransform).toEqual(payload.sourceTransform);

    const restored = await engine.setSplatFlipY(false);
    expect(readFloats(restored.storageBuffer)).toEqual(original);
    expect(readFloats(restored.shBuffer)).toEqual(originalSh);
    expect(restored.cullGrid).toBeDefined();
    expect(restored.positions).toBeUndefined();
  });

  test('a splat with no SH degree flips, leaving the placeholder SH buffer alone', async () => {
    const gpu = createFakeGpu();
    const engine = await bootWithGpu(gpu);
    const payload = makeSplatPayload(4, 0);
    const expected = payload.packed.slice();
    mirrorPackedSplatsY(expected, 4);
    mockSplatLoader.load.mockResolvedValueOnce(payload);
    await engine.loadSplats(new ArrayBuffer(8), { flipY: false });

    const flipped = await engine.setSplatFlipY(true);
    expect(flipped.shDegree).toBe(0);
    expect(flipped.shBuffer.size).toBe(16); // createShStorageBuffer's placeholder
    expect(readFloats(flipped.storageBuffer)).toEqual(expected);
  });

  test('a load during a pending flip discards the flip', async () => {
    const gpu = createFakeGpu();
    const engine = await bootWithGpu(gpu);
    mockSplatLoader.load.mockResolvedValueOnce(makeSplatPayload(5, 0, 1));
    await engine.loadSplats(new ArrayBuffer(8), { flipY: false });

    gpu.holdMaps = true;
    const flipping = engine.setSplatFlipY(true);
    mockSplatLoader.load.mockResolvedValueOnce(makeSplatPayload(3, 0, 9));
    const loading = engine.loadSplats(new ArrayBuffer(8), { flipY: true });
    gpu.releaseMaps();

    expect(await flipping).toBeNull();
    const loaded = await loading;
    expect(loaded.count).toBe(3);
    expect(mockScene.getRasterDrawable()).toBe(loaded);
    expect(mockScene.loadGeometry).toHaveBeenLastCalledWith(loaded);
  });

  test('a superseded load resolves to null and does not replace the scene', async () => {
    const gpu = createFakeGpu();
    const engine = await bootWithGpu(gpu);
    let resolveFirst;
    mockSplatLoader.load
      .mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce(makeSplatPayload(2, 0, 4));

    const first = engine.loadSplats(new ArrayBuffer(8));
    const second = await engine.loadSplats(new ArrayBuffer(8));
    resolveFirst(makeSplatPayload(7, 0, 5));

    expect(await first).toBeNull();
    expect(mockScene.getRasterDrawable()).toBe(second);
    expect(second.count).toBe(2);
  });

  test('the latest flip request wins over a pending one, including a no-op back to the loaded state', async () => {
    const gpu = createFakeGpu();
    const engine = await bootWithGpu(gpu);
    mockSplatLoader.load.mockResolvedValueOnce(makeSplatPayload(4, 0));
    const loaded = await engine.loadSplats(new ArrayBuffer(8), { flipY: false });

    gpu.holdMaps = true;
    const pendingFlip = engine.setSplatFlipY(true);
    const revert = engine.setSplatFlipY(false);
    gpu.releaseMaps();

    expect(await pendingFlip).toBeNull();
    expect(await revert).toBeNull();
    expect(mockScene.getRasterDrawable()).toBe(loaded);
  });

  test('flip is a no-op when the requested state is already loaded or nothing is loaded', async () => {
    const gpu = createFakeGpu();
    const engine = await bootWithGpu(gpu);
    expect(await engine.setSplatFlipY(true)).toBeNull();
    mockSplatLoader.load.mockResolvedValueOnce(makeSplatPayload(4, 0));
    await engine.loadSplats(new ArrayBuffer(8), { flipY: true });
    expect(await engine.setSplatFlipY(true)).toBeNull();
    expect(gpu.createCommandEncoder).not.toHaveBeenCalled();
  });

  test('destroy destroys the device once, after the scene has released its buffers', async () => {
    const gpu = createFakeGpu();
    const engine = await bootWithGpu(gpu);

    engine.destroy();
    engine.destroy();

    expect(gpu.destroy).toHaveBeenCalledTimes(1);
    expect(mockScene.destroy).toHaveBeenCalledTimes(1);
    expect(mockScene.destroy.mock.invocationCallOrder[0]).toBeLessThan(gpu.destroy.mock.invocationCallOrder[0]);
  });

  test('destroy leaves the shared splat loader running for scene-ops and the next engine', async () => {
    const gpu = createFakeGpu();
    const engine = await bootWithGpu(gpu);
    mockSplatLoader.load.mockResolvedValueOnce(makeSplatPayload(4, 0));
    await engine.loadSplats(new ArrayBuffer(8), { flipY: false });

    engine.destroy();

    expect(mockSplatLoader.destroy).not.toHaveBeenCalled();
  });

  test('a splat load still in flight at destroy is dropped without touching the scene', async () => {
    const gpu = createFakeGpu();
    const engine = await bootWithGpu(gpu);
    let resolveLoad;
    mockSplatLoader.load.mockReturnValueOnce(new Promise((resolve) => { resolveLoad = resolve; }));

    const pending = engine.loadSplats(new ArrayBuffer(8));
    await new Promise((resolve) => setTimeout(resolve, 0)); // let the dynamic import reach load()
    expect(mockSplatLoader.load).toHaveBeenCalledTimes(1);
    engine.destroy();
    mockScene.loadGeometry.mockClear();
    resolveLoad(makeSplatPayload(3, 0));

    expect(await pending).toBeNull();
    expect(mockScene.loadGeometry).not.toHaveBeenCalled();
    expect(mockSplatLoader.destroy).not.toHaveBeenCalled();
  });

  test('loading splats on a destroyed engine throws instead of installing into the released scene', async () => {
    const gpu = createFakeGpu();
    const engine = await bootWithGpu(gpu);
    engine.destroy();
    mockScene.loadGeometry.mockClear(); // drop the boot-time cube

    await expect(engine.loadSplats(new ArrayBuffer(8))).rejects.toThrow(/destroyed/);
    expect(mockScene.loadGeometry).not.toHaveBeenCalled();
  });
});
