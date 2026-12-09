const mockRendererInstances = { mesh: [], splat: [], tile: [], ray: [], hybrid: [] };

function mockRenderer(kind) {
  const renderer = {
    kind,
    init: jest.fn(),
    prepare: jest.fn(),
    record: jest.fn(),
    releaseDrawable: jest.fn(),
    destroy: jest.fn(),
    setPipeline: jest.fn(),
    setShaders: jest.fn(),
    setShader: jest.fn(),
    setShadowShader: jest.fn(),
    setReduction: jest.fn(),
    setDebugMode: jest.fn(),
    setMaxShDegree: jest.fn(),
    setRelight: jest.fn(),
    setSettings: jest.fn(),
    resetAccumulation: jest.fn(),
    updateTlasAndInstances: jest.fn(),
    readAccumulation: jest.fn(),
    readDiagnostics: jest.fn(),
    getStats: jest.fn(() => ({ backend: 'webgpu', renderMode: 'raytrace-gpu', spp: 7 })),
    getReductionInfo: jest.fn(() => ({ mode: 'none', sort: 'radix', visible: -1 })),
  };
  mockRendererInstances[kind].push(renderer);
  return renderer;
}

jest.mock('../scripts/engine/renderers/mesh-renderer.js', () => ({
  MeshRenderer: jest.fn(() => mockRenderer('mesh')),
}));
jest.mock('../scripts/engine/renderers/splat-renderer.js', () => ({
  SplatRenderer: jest.fn(() => mockRenderer('splat')),
}));
jest.mock('../scripts/engine/renderers/splat-tile-renderer.js', () => ({
  SplatTileRenderer: jest.fn(() => mockRenderer('tile')),
}));
jest.mock('../scripts/engine/renderers/raytrace-renderer.js', () => ({
  RayTraceRenderer: jest.fn(() => mockRenderer('ray')),
}));
jest.mock('../scripts/engine/renderers/hybrid-shadow-renderer.js', () => ({
  HybridShadowRenderer: jest.fn(() => mockRenderer('hybrid')),
}));

const mockTimers = [];
jest.mock('../scripts/engine/gpu-timer.js', () => ({
  GpuTimer: jest.fn(() => {
    const timer = {
      beginFrame: jest.fn(),
      span: jest.fn(() => null),
      resolve: jest.fn(),
      readback: jest.fn(),
      getDurations: jest.fn(() => ({ trace: 1 })),
      destroy: jest.fn(),
    };
    mockTimers.push(timer);
    return timer;
  }),
}));

import { createWebGPUScene } from '../scripts/engine/webgpu-scene.js';

function setup() {
  const encoder = { finish: jest.fn(() => ({ done: true })) };
  const device = {
    createCommandEncoder: jest.fn(() => encoder),
    queue: { submit: jest.fn(), onSubmittedWorkDone: jest.fn(async () => {}) },
  };
  const context = {
    configure: jest.fn(),
    getCurrentTexture: jest.fn(() => ({ createView: jest.fn(() => ({ target: true })) })),
  };
  const canvas = { clientWidth: 80, clientHeight: 60, width: 80, height: 60 };
  const camera = {
    zoom: 5,
    updateViewMatrix: jest.fn(),
    getViewMatrix: jest.fn(() => new Float32Array(16)),
  };
  const scene = createWebGPUScene(device, context, 'bgra8unorm', canvas, camera);
  return {
    scene,
    device,
    encoder,
    canvas,
    mesh: mockRendererInstances.mesh.at(-1),
    splat: mockRendererInstances.splat.at(-1),
    tile: mockRendererInstances.tile.at(-1),
    ray: mockRendererInstances.ray.at(-1),
    hybrid: mockRendererInstances.hybrid.at(-1),
  };
}

describe('WebGPU scene ray tracing registry', () => {
  let scheduled;

  beforeEach(() => {
    scheduled = [];
    global.requestAnimationFrame = jest.fn((callback) => { scheduled.push(callback); return scheduled.length; });
  });

  test('retains separate raster/ray drawables while switching modes', () => {
    const { scene, mesh, ray } = setup();
    const rasterDrawable = { kind: 'mesh', vertexCount: 6, bounds: { radius: 1 } };
    const rayDrawable = { kind: 'raytrace', bounds: { radius: 2 } };
    scene.loadGeometry(rasterDrawable);
    scene.loadRayGeometry(rayDrawable);
    scene.setRayTracingShader('ray wgsl');
    expect(scene.getDrawable()).toBe(rasterDrawable);

    scene.setRenderMode('raytrace-gpu');
    expect(scene.getDrawable()).toBe(rayDrawable);
    expect(ray.prepare).toHaveBeenCalledWith(rayDrawable);
    expect(mesh.releaseDrawable).not.toHaveBeenCalled();

    scene.setRenderMode('raster');
    expect(scene.getDrawable()).toBe(rasterDrawable);
    expect(mesh.prepare).toHaveBeenCalledWith(rasterDrawable);
    expect(ray.releaseDrawable).not.toHaveBeenCalled();
  });

  test('dispatches GPU ray frames without advancing user-script animation', () => {
    const { scene, device, mesh, ray } = setup();
    const update = jest.fn();
    scene.updateUserScript({ init: jest.fn(), update });
    const rasterDrawable = { kind: 'mesh', vertexCount: 6, bounds: { radius: 1 } };
    const rayDrawable = { kind: 'raytrace', bounds: { radius: 2 } };
    scene.loadGeometry(rasterDrawable);
    scene.loadRayGeometry(rayDrawable);
    scene.setRayTracingShader('ray wgsl');
    scene.setRenderMode('raytrace-gpu');
    scene.start();

    scheduled.shift()(16);
    expect(ray.record).toHaveBeenCalledWith(expect.objectContaining({ width: 80, height: 60 }), rayDrawable);
    expect(update).not.toHaveBeenCalled();
    expect(device.queue.submit).toHaveBeenCalled();

    scene.setRenderMode('raster');
    scheduled.shift()(32);
    expect(mesh.record).toHaveBeenCalledWith(expect.objectContaining({ width: 80, height: 60 }), rasterDrawable);
    expect(update).toHaveBeenCalledTimes(1);
  });

  test('rejects unavailable/unknown modes with explicit capability errors', () => {
    const { scene } = setup();
    expect(() => scene.setRenderMode('raytrace-gpu')).toThrow(/shader is unavailable/);
    scene.setRayTracingShader('ray wgsl');
    expect(() => scene.setRenderMode('raytrace-gpu')).toThrow(/No ray-traceable scene/);
    expect(() => scene.setRenderMode('hybrid-shadows')).toThrow(/shaders are unavailable/);
    try {
      scene.setRenderMode('unknown-mode');
    } catch (error) {
      expect(error.code).toBe('UNSUPPORTED_RENDER_MODE');
    }
  });

  test('dispatches hybrid mesh frames with animation and requires a ray sidecar', () => {
    const { scene, hybrid } = setup();
    const update = jest.fn();
    scene.updateUserScript({ init: jest.fn(), update });
    scene.setHybridShaders('gbuffer wgsl', 'composite wgsl');
    scene.setHybridShadowShader('shadow wgsl');
    scene.loadGeometry({ kind: 'mesh', vertexCount: 3 });
    expect(() => scene.setRenderMode('hybrid-shadows')).toThrow(/ray-traceable mesh sidecar/);

    const drawable = {
      kind: 'mesh', vertexCount: 6, bounds: { radius: 1 }, rayTracing: { preparedRayScene: {} },
    };
    scene.loadGeometry(drawable);
    scene.setRenderMode('hybrid-shadows');
    scene.start();
    scheduled.shift()(16);
    expect(hybrid.prepare).toHaveBeenCalledWith(drawable);
    expect(hybrid.record).toHaveBeenCalledWith(expect.objectContaining({ width: 80, height: 60 }), drawable);
    expect(update).toHaveBeenCalledTimes(1);
  });

  test('routes settings, partial TLAS updates, stats, and idempotent cleanup', () => {
    const { scene, mesh, splat, tile, ray, hybrid } = setup();
    const rasterDrawable = { kind: 'mesh', vertexCount: 6 };
    const rayDrawable = { kind: 'raytrace' };
    scene.loadGeometry(rasterDrawable);
    scene.loadRayGeometry(rayDrawable);
    scene.setRayTracingShader('ray wgsl');
    scene.setRayTracingSettings({ samplesPerFrame: 2 });
    scene.resetRayAccumulation();
    const packed = { buffers: true };
    const ranges = { nodeByteLength: 32 };
    scene.updateRayTlasAndInstances(rayDrawable, packed, ranges);
    expect(ray.setSettings).toHaveBeenCalledWith({ samplesPerFrame: 2 });
    expect(ray.resetAccumulation).toHaveBeenCalled();
    expect(ray.updateTlasAndInstances).toHaveBeenCalledWith(rayDrawable, packed, ranges);

    scene.setRenderMode('raytrace-gpu');
    expect(scene.getStats()).toMatchObject({ backend: 'webgpu', renderMode: 'raytrace-gpu', spp: 7, passMs: { trace: 1 } });
    scene.destroy();
    scene.destroy();
    expect(mesh.destroy).toHaveBeenCalledTimes(1);
    expect(splat.destroy).toHaveBeenCalledTimes(1);
    expect(tile.destroy).toHaveBeenCalledTimes(1);
    expect(ray.destroy).toHaveBeenCalledTimes(1);
    expect(hybrid.destroy).toHaveBeenCalledTimes(1);
    expect(ray.releaseDrawable).toHaveBeenCalledTimes(1);
  });
});

describe('WebGPU scene splat drawable release', () => {
  beforeEach(() => {
    global.requestAnimationFrame = jest.fn(() => 1);
  });

  test.each(['instanced', 'tile'])('replacing a splat frees it through both splat renderers (%s active)', (mode) => {
    const { scene, splat, tile } = setup();
    scene.setSplatRenderMode(mode);
    const splatDrawable = { kind: 'splat', count: 4 };
    scene.loadGeometry(splatDrawable);
    scene.loadGeometry({ kind: 'mesh', vertexCount: 3 });

    // The instanced renderer owns the drawable's GPU buffers; releasing only the
    // active (tile) renderer used to leak them.
    expect(splat.releaseDrawable).toHaveBeenCalledWith(splatDrawable);
    expect(tile.releaseDrawable).toHaveBeenCalledWith(splatDrawable);
  });

  test('destroy frees an active splat through both splat renderers', () => {
    const { scene, splat, tile } = setup();
    scene.setSplatRenderMode('tile');
    const splatDrawable = { kind: 'splat', count: 4 };
    scene.loadGeometry(splatDrawable);
    scene.destroy();
    expect(splat.releaseDrawable).toHaveBeenCalledWith(splatDrawable);
    expect(tile.releaseDrawable).toHaveBeenCalledWith(splatDrawable);
  });

  test('leaving Tile frees its buffers without touching the instanced renderer', () => {
    const { scene, splat, tile } = setup();
    const splatDrawable = { kind: 'splat', count: 4 };
    scene.loadGeometry(splatDrawable);
    scene.setSplatRenderMode('tile');
    expect(tile.prepare).toHaveBeenCalledWith(splatDrawable);

    scene.setSplatRenderMode('instanced');
    expect(tile.releaseDrawable).toHaveBeenCalledWith(splatDrawable);
    // SplatRenderer.releaseDrawable destroys the drawable's own buffers.
    expect(splat.releaseDrawable).not.toHaveBeenCalled();
    expect(splat.prepare).toHaveBeenLastCalledWith(splatDrawable);
  });

  test('SH degree reaches both splat renderers', () => {
    const { scene, splat, tile } = setup();
    scene.setSplatShDegree(1);
    expect(splat.setMaxShDegree).toHaveBeenCalledWith(1);
    expect(tile.setMaxShDegree).toHaveBeenCalledWith(1);
  });

  test('relight state reaches both splat renderers', () => {
    const { scene, splat, tile } = setup();
    const state = { enabled: true, ambient: 0.3 };
    scene.setSplatRelight(state);
    expect(splat.setRelight).toHaveBeenCalledWith(state);
    expect(tile.setRelight).toHaveBeenCalledWith(state);
  });

  test('debug mode reaches both splat renderers', () => {
    const { scene, splat, tile } = setup();
    scene.setSplatDebugMode('tile-density');
    expect(splat.setDebugMode).toHaveBeenCalledWith('tile-density');
    expect(tile.setDebugMode).toHaveBeenCalledWith('tile-density');
  });
});

describe('WebGPU scene post-processing', () => {
  let scheduled;
  const BLUR = '//! effect Blur\n//! passes 2\n//! param radius int 2 0 8\nstruct Params { texel: vec4<f32>, clip: vec4<f32>, radius: f32, }';
  const DOF = '//! effect DoF\n//! requires depth\n//! param focus float 1 0 2\nstruct Params { texel: vec4<f32>, clip: vec4<f32>, focus: f32, }';

  beforeEach(() => {
    scheduled = [];
    global.requestAnimationFrame = jest.fn((callback) => { scheduled.push(callback); return scheduled.length; });
    global.GPUTextureUsage = { RENDER_ATTACHMENT: 16, TEXTURE_BINDING: 4 };
    global.GPUBufferUsage = { UNIFORM: 64, COPY_DST: 8 };
  });

  function setupPost() {
    const ctx = setup();
    const passes = [];
    const textures = [];
    const pass = { setPipeline: jest.fn(), setBindGroup: jest.fn(), draw: jest.fn(), end: jest.fn() };
    ctx.encoder.beginRenderPass = jest.fn((desc) => { passes.push(desc); return pass; });
    Object.assign(ctx.device, {
      createTexture: jest.fn(() => {
        const t = { createView: jest.fn(() => ({ tex: textures.length })), destroy: jest.fn() };
        textures.push(t);
        return t;
      }),
      createShaderModule: jest.fn(() => ({})),
      createRenderPipeline: jest.fn(() => ({ getBindGroupLayout: jest.fn(() => ({})) })),
      createBuffer: jest.fn(({ size }) => ({ size, destroy: jest.fn() })),
      createBindGroup: jest.fn(() => ({})),
    });
    ctx.device.queue.writeBuffer = jest.fn();
    ctx.scene.setPostEffectSources({ postBlurWgsl: BLUR, postDofWgsl: DOF });
    ctx.scene.loadGeometry({ kind: 'mesh', vertexCount: 6, bounds: { radius: 1 } });
    return { ...ctx, passes, textures };
  }

  test('exposes the catalog parsed from pragmas, without shader source', () => {
    const { scene } = setupPost();
    const catalog = scene.getPostEffectCatalog();
    expect(catalog.map((e) => e.id)).toEqual(['blur', 'dof']);
    expect(catalog[0].params[0]).toMatchObject({ name: 'radius', type: 'int' });
    expect(catalog[1].requiresDepth).toBe(true);
    expect(catalog[0].wgsl).toBeUndefined();
  });

  test('with no enabled effect the renderer targets the swapchain and no post pass runs', () => {
    const { scene, mesh, passes, device } = setupPost();
    scene.setPostEffects([{ id: 'blur', enabled: false, params: {} }]);
    scene.start();
    scheduled.shift()(16);
    expect(mesh.record.mock.calls.at(-1)[0].targetView).toEqual({ target: true });
    expect(passes).toHaveLength(0);
    expect(device.createTexture).not.toHaveBeenCalled();
  });

  test('an enabled effect renders offscreen then post-processes into the swapchain', () => {
    const { scene, mesh, passes } = setupPost();
    mesh.getDepthView = jest.fn(() => 'depth');
    scene.setPostEffects([{ id: 'blur', enabled: true, params: { radius: 3 } }]);
    scene.start();
    scheduled.shift()(16);
    expect(mesh.record.mock.calls.at(-1)[0].targetView).not.toEqual({ target: true });
    // Blur is two passes; the last one writes the swapchain view.
    expect(passes).toHaveLength(2);
    expect(passes.at(-1).colorAttachments[0].view).toEqual({ target: true });
    // The scene hands its GPU timer to the post chain, one span request per pass.
    expect(mockTimers.at(-1).span.mock.calls.map(([name]) => name)).toEqual(['post-blur', 'post-blur']);
  });

  test('the offscreen target view is created once and reused across frames', () => {
    const { scene, mesh } = setupPost();
    mesh.getDepthView = jest.fn(() => 'depth');
    scene.setPostEffects([{ id: 'blur', enabled: true, params: {} }]);
    scene.start();
    scheduled.shift()(16);
    const first = mesh.record.mock.calls.at(-1)[0].targetView;
    scheduled.shift()(32);
    expect(mesh.record.mock.calls.at(-1)[0].targetView).toBe(first);
  });

  test('depth effects are skipped for splats and when nothing else is enabled', () => {
    const { scene, splat, passes, device } = setupPost();
    scene.loadGeometry({ kind: 'splat', count: 1, bounds: { radius: 1 } });
    scene.setPostEffects([{ id: 'dof', enabled: true, params: {} }]);
    scene.start();
    scheduled.shift()(16);
    expect(splat.record.mock.calls.at(-1)[0].targetView).toEqual({ target: true });
    expect(passes).toHaveLength(0);
    expect(device.createTexture).not.toHaveBeenCalled();
  });

  test('never post-processes ray tracing frames', () => {
    const { scene, ray, passes } = setupPost();
    scene.loadRayGeometry({ kind: 'raytrace', bounds: { radius: 1 } });
    scene.setRayTracingShader('ray wgsl');
    scene.setRenderMode('raytrace-gpu');
    scene.setPostEffects([{ id: 'blur', enabled: true, params: {} }]);
    scene.start();
    scheduled.shift()(16);
    expect(ray.record.mock.calls.at(-1)[0].targetView).toEqual({ target: true });
    expect(passes).toHaveLength(0);
  });
});

describe('WebGPU scene frame timing', () => {
  let scheduled;

  beforeEach(() => {
    scheduled = [];
    global.requestAnimationFrame = jest.fn((callback) => { scheduled.push(callback); return scheduled.length; });
  });

  test('first frame after start and after resume reports 0, then the real delta', () => {
    const { scene } = setup();
    const update = jest.fn();
    scene.updateUserScript({ init: jest.fn(), update });
    scene.loadGeometry({ kind: 'mesh', vertexCount: 6, bounds: { radius: 1 } });
    scene.start();

    // The rAF timestamp is time since page load; it must not become the first delta.
    scheduled.shift()(10000);
    expect(update.mock.calls.at(-1)[1]).toBe(0);
    scheduled.shift()(10016);
    expect(update.mock.calls.at(-1)[1]).toBeCloseTo(0.016);

    scene.pause();
    scheduled.shift()(20000); // drain the pending callback while paused
    scene.resume();
    scheduled.shift()(60000);
    expect(update.mock.calls.at(-1)[1]).toBe(0);
    scheduled.shift()(60025);
    expect(update.mock.calls.at(-1)[1]).toBeCloseTo(0.025);
  });

  test('switching render mode restarts the delta clock', () => {
    const { scene } = setup();
    const update = jest.fn();
    scene.updateUserScript({ init: jest.fn(), update });
    scene.loadGeometry({ kind: 'mesh', vertexCount: 6, bounds: { radius: 1 } });
    scene.loadRayGeometry({ kind: 'raytrace', bounds: { radius: 1 } });
    scene.setRayTracingShader('ray wgsl');
    scene.start();
    scheduled.shift()(1000);
    scene.setRenderMode('raytrace-gpu');
    scheduled.shift()(1016);
    scene.setRenderMode('raster');
    scheduled.shift()(90000);
    expect(update.mock.calls.at(-1)[1]).toBe(0);
  });
});

describe('WebGPU scene per-frame matrices', () => {
  let scheduled;

  beforeEach(() => {
    scheduled = [];
    global.requestAnimationFrame = jest.fn((callback) => { scheduled.push(callback); return scheduled.length; });
  });

  test('projection matrix is reused while the viewport is unchanged and rebuilt on resize', () => {
    const { scene, mesh, canvas } = setup();
    scene.loadGeometry({ kind: 'mesh', vertexCount: 6, bounds: { radius: 1 } });
    scene.start();
    scheduled.shift()(16);
    const first = mesh.record.mock.calls.at(-1)[0].projectionMatrix;
    scheduled.shift()(32);
    expect(mesh.record.mock.calls.at(-1)[0].projectionMatrix).toBe(first);

    canvas.clientWidth = 100;
    scheduled.shift()(48);
    const resized = mesh.record.mock.calls.at(-1)[0].projectionMatrix;
    expect(resized).not.toBe(first);
    expect(resized[0]).toBeCloseTo(first[0] * 80 / 100);
  });

  test('the user script sees an identity model matrix on every frame', () => {
    const { scene, mesh } = setup();
    const seen = [];
    scene.updateUserScript({
      init: jest.fn(),
      update: (state) => {
        seen.push(Array.from(state.modelViewMatrix));
        state.modelViewMatrix[12] = 7; // translate, as a script would
      },
    });
    scene.loadGeometry({ kind: 'mesh', vertexCount: 6, bounds: { radius: 1 } });
    scene.start();
    scheduled.shift()(16);
    scheduled.shift()(32);
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    expect(seen).toEqual([identity, identity]);
    expect(mesh.record.mock.calls.at(-1)[0].sceneState.modelViewMatrix[12]).toBe(7);
  });
});

describe('WebGPU scene view state', () => {
  let scheduled;

  beforeEach(() => {
    scheduled = [];
    global.requestAnimationFrame = jest.fn((callback) => { scheduled.push(callback); return scheduled.length; });
  });

  test('getViewState exposes the last rendered frame matrices and bounds', () => {
    const { scene, splat } = setup();
    expect(scene.getViewState()).toBeNull();
    const bounds = { center: [1, 2, 3], radius: 2 };
    scene.loadGeometry({ kind: 'splat', count: 4, bounds });
    scene.start();
    scheduled.shift()(16);
    const first = scene.getViewState();
    const frame = splat.record.mock.calls.at(-1)[0];
    expect(first).toEqual(expect.objectContaining({ width: 80, height: 60, bounds }));
    expect(first.viewMatrix).toBe(frame.viewMatrix);
    expect(first.projectionMatrix).toBe(frame.projectionMatrix);
    scheduled.shift()(32);
    expect(scene.getViewState().frame).toBe(first.frame + 1);
  });
});
