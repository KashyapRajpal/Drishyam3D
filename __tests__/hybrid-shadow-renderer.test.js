import {
  HYBRID_GBUFFER_FORMATS,
  createHybridGBuffer,
  createHybridVisibilityFallback,
  createHybridVisibilityTarget,
  destroyHybridGBuffer,
  destroyHybridVisibilityTarget,
} from '../scripts/engine/raytracing/hybrid/gbuffer-layout.js';
import { HybridShadowRenderer } from '../scripts/engine/renderers/hybrid-shadow-renderer.js';
import { createIdentityMatrix } from '../scripts/engine/matrix.js';
import { prepareRayScene } from '../scripts/engine/raytracing/core/ray-scene.js';

function trackedResource(desc = {}) {
  const resource = {
    desc,
    destroy: jest.fn(),
    createView: jest.fn(() => ({ resource })),
  };
  return resource;
}

function deviceHarness() {
  const textures = [];
  const buffers = [];
  const device = {
    limits: {
      maxStorageBuffersPerShaderStage: 8,
      maxStorageBufferBindingSize: 1 << 24,
      maxBufferSize: 1 << 24,
    },
    queue: { writeTexture: jest.fn(), writeBuffer: jest.fn() },
    createTexture: jest.fn((desc) => {
      const texture = trackedResource(desc);
      textures.push(texture);
      return texture;
    }),
    createBuffer: jest.fn((desc) => {
      const buffer = trackedResource(desc);
      buffers.push(buffer);
      return buffer;
    }),
    createSampler: jest.fn(() => ({ sampler: true })),
    createBindGroupLayout: jest.fn((desc) => ({ desc })),
    createPipelineLayout: jest.fn((desc) => ({ desc })),
    createBindGroup: jest.fn((desc) => ({ desc })),
    createShaderModule: jest.fn((desc) => ({ desc })),
    createRenderPipeline: jest.fn((desc) => ({ desc })),
    createComputePipeline: jest.fn((desc) => ({ desc })),
  };
  return { device, textures, buffers };
}

function passHarness() {
  return {
    setPipeline: jest.fn(),
    setBindGroup: jest.fn(),
    setVertexBuffer: jest.fn(),
    setIndexBuffer: jest.fn(),
    drawIndexed: jest.fn(),
    draw: jest.fn(),
    end: jest.fn(),
  };
}

function meshBuffers(name) {
  return {
    position: trackedResource({ name: `${name}-position` }),
    normal: trackedResource({ name: `${name}-normal` }),
    texCoord: trackedResource({ name: `${name}-texcoord` }),
    indices: trackedResource({ name: `${name}-indices` }),
  };
}

function triangleRayScene() {
  return prepareRayScene({
    geometries: [{
      id: 0,
      revision: 0,
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
      normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
      indices: new Uint16Array([0, 1, 2]),
    }],
    instances: [{ id: 0, geometryIndex: 0, materialIndex: 0, worldMatrix: createIdentityMatrix() }],
    materials: [{ baseColor: [1, 1, 1, 1] }],
    lights: [],
    environment: { color: [0, 0, 0] },
  });
}

/** Every write the queue received for one buffer, in order. */
function writesTo(device, buffer) {
  return device.queue.writeBuffer.mock.calls.filter((call) => call[0] === buffer);
}

describe('hybrid G-buffer resources', () => {
  beforeEach(() => {
    global.GPUTextureUsage = { RENDER_ATTACHMENT: 1, TEXTURE_BINDING: 2, COPY_DST: 4, STORAGE_BINDING: 8 };
  });

  test('uses the specified formats and destroys a complete attachment set once', () => {
    const { device, textures } = deviceHarness();
    const gbuffer = createHybridGBuffer(device, 32, 16);
    expect(device.createTexture.mock.calls.map((call) => call[0].format)).toEqual([
      HYBRID_GBUFFER_FORMATS.worldPosition,
      HYBRID_GBUFFER_FORMATS.normal,
      HYBRID_GBUFFER_FORMATS.albedo,
      HYBRID_GBUFFER_FORMATS.depth,
    ]);
    destroyHybridGBuffer(gbuffer);
    destroyHybridGBuffer(gbuffer);
    textures.forEach((texture) => expect(texture.destroy).toHaveBeenCalledTimes(1));
  });

  test('creates a one-pixel fully visible shadow fallback', () => {
    const { device } = deviceHarness();
    const fallback = createHybridVisibilityFallback(device);
    expect(fallback.desc).toMatchObject({ size: [1, 1, 1], format: 'rgba8unorm' });
    expect(device.queue.writeTexture.mock.calls[0][1]).toEqual(new Uint8Array([255, 0, 0, 255]));
  });

  test('creates and idempotently destroys a screen-sized storage visibility target', () => {
    const { device } = deviceHarness();
    const target = createHybridVisibilityTarget(device, 24, 12);
    expect(target.texture.desc).toMatchObject({ size: [24, 12, 1], format: 'rgba8unorm' });
    destroyHybridVisibilityTarget(target);
    destroyHybridVisibilityTarget(target);
    expect(target.texture.destroy).toHaveBeenCalledTimes(1);
  });
});

describe('HybridShadowRenderer G-buffer foundation', () => {
  beforeEach(() => {
    global.GPUTextureUsage = { RENDER_ATTACHMENT: 1, TEXTURE_BINDING: 2, COPY_DST: 4, STORAGE_BINDING: 8 };
    global.GPUBufferUsage = { UNIFORM: 1, COPY_DST: 2, STORAGE: 4 };
    global.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
  });

  test('records G-buffer then composite and draws every mesh primitive', () => {
    const { device } = deviceHarness();
    const passes = [];
    const encoder = {
      beginRenderPass: jest.fn((desc) => {
        const pass = passHarness();
        passes.push({ desc, pass });
        return pass;
      }),
    };
    const texture = trackedResource({ name: 'borrowed-texture' });
    const drawable = {
      kind: 'mesh',
      vertexCount: 9,
      rayTracing: { preparedRayScene: {} },
      primitives: [
        { buffers: meshBuffers('a'), texture, indexCount: 3, indexFormat: 'uint16', material: { baseColor: [1, 0, 0, 1] }, worldMatrix: createIdentityMatrix() },
        { buffers: meshBuffers('b'), texture: null, indexCount: 6, indexFormat: 'uint32', material: { baseColor: [0, 1, 0, 1] }, worldMatrix: createIdentityMatrix() },
      ],
    };
    const renderer = new HybridShadowRenderer(device, 'bgra8unorm');
    renderer.setShaders('gbuffer shader', 'composite shader');
    renderer.setLight({ type: 'point', position: [2, 3, 4], color: [1, 0.8, 0.6], intensity: 5 });
    renderer.prepare(drawable);
    renderer.record({
      device,
      encoder,
      targetView: 'target',
      viewMatrix: createIdentityMatrix(),
      projectionMatrix: createIdentityMatrix(),
      width: 80,
      height: 60,
      sceneState: { modelViewMatrix: createIdentityMatrix() },
      gpuTimer: { span: jest.fn((name) => ({ name })) },
    }, drawable);

    expect(passes.map(({ desc }) => desc.label)).toEqual(['Hybrid G-buffer pass', 'Hybrid composite pass']);
    expect(passes[0].pass.drawIndexed.mock.calls.map((call) => call[0])).toEqual([3, 6]);
    expect(passes[0].pass.setBindGroup.mock.calls.filter((call) => call[0] === 0)[0][1])
      .not.toBe(passes[0].pass.setBindGroup.mock.calls.filter((call) => call[0] === 0)[1][1]);
    expect(passes[1].pass.draw).toHaveBeenCalledWith(3);
    expect(device.queue.writeBuffer).toHaveBeenCalledTimes(5); // frame + material per draw, then light
    expect(renderer.getStats()).toMatchObject({ renderMode: 'hybrid-shadows', triangleCount: 3, instanceCount: 2 });
  });

  test('replaces all attachments before destroying the old set and never destroys borrowed mesh resources', () => {
    const { device } = deviceHarness();
    const drawable = {
      kind: 'mesh',
      vertexCount: 3,
      primitives: [{
        buffers: meshBuffers('shared'),
        texture: trackedResource({ name: 'borrowed-texture' }),
        indexCount: 3,
        worldMatrix: createIdentityMatrix(),
      }],
    };
    const renderer = new HybridShadowRenderer(device, 'bgra8unorm');
    renderer.setShaders('gbuffer shader', 'composite shader');
    const record = (width, height) => renderer.record({
      device,
      encoder: { beginRenderPass: jest.fn(() => passHarness()) },
      targetView: 'target',
      viewMatrix: createIdentityMatrix(),
      projectionMatrix: createIdentityMatrix(),
      width,
      height,
      sceneState: { modelViewMatrix: createIdentityMatrix() },
    }, drawable);
    record(20, 10);
    const oldGBuffer = renderer.gbuffer;
    record(40, 30);
    expect(renderer.gbuffer).not.toBe(oldGBuffer);
    for (const attachment of [oldGBuffer.worldPosition, oldGBuffer.normal, oldGBuffer.albedo, oldGBuffer.depth]) {
      expect(attachment.texture.destroy).toHaveBeenCalledTimes(1);
    }

    renderer.releaseDrawable(drawable);
    renderer.releaseDrawable(drawable);
    Object.values(drawable.primitives[0].buffers).forEach((buffer) => expect(buffer.destroy).not.toHaveBeenCalled());
    expect(drawable.primitives[0].texture.destroy).not.toHaveBeenCalled();
    renderer.destroy();
    renderer.destroy();
    for (const attachment of [renderer.gbuffer].filter(Boolean)) expect(attachment.destroyed).toBe(true);
  });

  test('validates directional and point light inputs', () => {
    const { device } = deviceHarness();
    const renderer = new HybridShadowRenderer(device, 'bgra8unorm');
    expect(() => renderer.setLight({ type: 'spot' })).toThrow(/directional or point/);
    expect(() => renderer.setLight({ type: 'point' })).toThrow(/point light vector/);
    expect(() => renderer.setLight({ intensity: -1 })).toThrow(/intensity/);
  });

  test('keeps the hybrid default light values, with no position field', () => {
    const { device } = deviceHarness();
    const renderer = new HybridShadowRenderer(device, 'bgra8unorm');
    expect(renderer.light).toEqual({
      type: 'directional', direction: [-0.5, -1, -0.3], color: [1, 1, 1], intensity: 1, ambient: 0.2, exposure: 1,
    });
    expect('position' in renderer.light).toBe(false);
    expect(() => renderer.setLight({ type: 'point' })).toThrow(/point light vector/);
  });

  test('records G-buffer, any-hit shadow, and composite passes while retaining BLASes across transforms', () => {
    const { device } = deviceHarness();
    const orderedPasses = [];
    const renderPasses = [];
    const computePass = {
      setPipeline: jest.fn(), setBindGroup: jest.fn(), dispatchWorkgroups: jest.fn(), end: jest.fn(),
    };
    const encoder = {
      beginRenderPass: jest.fn((desc) => {
        const pass = passHarness();
        orderedPasses.push(desc.label);
        renderPasses.push(pass);
        return pass;
      }),
      beginComputePass: jest.fn((desc) => {
        orderedPasses.push(desc.label);
        return computePass;
      }),
    };
    const scene = triangleRayScene();
    const drawable = {
      kind: 'mesh',
      vertexCount: 3,
      primitives: [{
        buffers: meshBuffers('triangle'), texture: null, indexCount: 3, indexFormat: 'uint16',
        material: { baseColor: [1, 1, 1, 1] }, worldMatrix: createIdentityMatrix(),
      }],
      rayTracing: { preparedRayScene: scene, geometryRevision: 0, instanceRevision: 0 },
    };
    const renderer = new HybridShadowRenderer(device, 'bgra8unorm');
    renderer.setShaders('gbuffer shader', 'composite shader');
    renderer.setShadowShader('shadow shader');
    const frame = {
      device,
      encoder,
      targetView: 'target',
      viewMatrix: createIdentityMatrix(),
      projectionMatrix: createIdentityMatrix(),
      width: 65,
      height: 33,
      sceneState: { modelViewMatrix: createIdentityMatrix() },
      gpuTimer: { span: jest.fn((name) => ({ name })) },
    };
    renderer.record(frame, drawable);
    expect(orderedPasses).toEqual([
      'Hybrid G-buffer pass', 'Hybrid any-hit shadow pass', 'Hybrid composite pass',
    ]);
    expect(computePass.dispatchWorkgroups).toHaveBeenCalledWith(9, 5);
    const firstShadow = renderer.drawableStates.get(drawable).shadow;
    const firstBlas = firstShadow.acceleration.blases[0];
    const firstResources = firstShadow.sceneResources;

    frame.sceneState.modelViewMatrix = createIdentityMatrix();
    frame.sceneState.modelViewMatrix[12] = 2;
    orderedPasses.length = 0;
    renderer.record(frame, drawable);
    const updatedShadow = renderer.drawableStates.get(drawable).shadow;
    expect(updatedShadow.acceleration.blases[0]).toBe(firstBlas);
    expect(updatedShadow.sceneResources).toBe(firstResources);
    expect(updatedShadow.effectiveScene.instances[0].worldMatrix[12]).toBeCloseTo(2);
    expect(device.queue.writeBuffer.mock.calls.some((call) => call[0].desc?.label === 'Ray tracing instances')).toBe(true);
    expect(orderedPasses).toEqual([
      'Hybrid G-buffer pass', 'Hybrid any-hit shadow pass', 'Hybrid composite pass',
    ]);
  });
});

describe('HybridShadowRenderer per-frame uploads', () => {
  beforeEach(() => {
    global.GPUTextureUsage = { RENDER_ATTACHMENT: 1, TEXTURE_BINDING: 2, COPY_DST: 4, STORAGE_BINDING: 8 };
    global.GPUBufferUsage = { UNIFORM: 1, COPY_DST: 2, STORAGE: 4 };
    global.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
  });

  function setup() {
    const { device } = deviceHarness();
    const drawable = {
      kind: 'mesh',
      vertexCount: 3,
      primitives: [{
        buffers: meshBuffers('upload'), texture: null, indexCount: 3, indexFormat: 'uint16',
        material: { baseColor: [1, 0, 0, 1] }, worldMatrix: createIdentityMatrix(),
      }],
    };
    const renderer = new HybridShadowRenderer(device, 'bgra8unorm');
    renderer.setShaders('gbuffer shader', 'composite shader');
    const frame = (modelViewMatrix = createIdentityMatrix()) => ({
      device,
      encoder: { beginRenderPass: jest.fn(() => passHarness()) },
      targetView: 'target',
      viewMatrix: createIdentityMatrix(),
      projectionMatrix: createIdentityMatrix(),
      width: 20,
      height: 10,
      sceneState: { modelViewMatrix },
    });
    return { device, drawable, renderer, frame };
  }

  test('uploads a primitive material once across frames, and again after its bytes change', () => {
    const { device, drawable, renderer, frame } = setup();
    for (let i = 0; i < 4; i++) renderer.record(frame(), drawable);
    const materialBuffer = renderer.drawableStates.get(drawable).primitives[0].materialBuffer;
    expect(writesTo(device, materialBuffer)).toHaveLength(1);

    drawable.primitives[0].material.baseColor[2] = 0.5; // in-place edit, same array identity
    renderer.record(frame(), drawable);
    renderer.record(frame(), drawable);
    const writes = writesTo(device, materialBuffer);
    expect(writes).toHaveLength(2);
    expect([...writes[1][2].subarray(0, 4)]).toEqual([1, 0, 0.5, 1]);
  });

  test('recomputes the cached primitive inverse only when the model matrix changes', () => {
    const { device, drawable, renderer, frame } = setup();
    renderer.record(frame(), drawable);
    const primitive = renderer.drawableStates.get(drawable).primitives[0];
    const first = primitive.inverse;
    renderer.record(frame(), drawable);
    expect(primitive.inverse).toBe(first);

    const moved = createIdentityMatrix();
    moved[12] = 2;
    renderer.record(frame(moved), drawable);
    expect(primitive.inverse).not.toBe(first);
    expect(primitive.inverse[12]).toBeCloseTo(-2);
    const frameWrites = writesTo(device, primitive.frameBuffer);
    const latest = frameWrites[frameWrites.length - 1][2];
    expect(latest[32 + 12]).toBeCloseTo(2); // model
    expect(latest[48 + 12]).toBeCloseTo(-2); // inverse model
  });

  test('a singular model still throws, and the cache recovers on the next valid model', () => {
    const { drawable, renderer, frame } = setup();
    renderer.record(frame(), drawable);
    const primitive = renderer.drawableStates.get(drawable).primitives[0];
    expect(() => renderer.record(frame(new Float32Array(16)), drawable)).toThrow(/singular/);
    renderer.record(frame(), drawable);
    expect(primitive.inverse[0]).toBeCloseTo(1);
  });

  test('rewrites the light uniform after setLight, and skips it while the light is unchanged', () => {
    const { device, drawable, renderer, frame } = setup();
    renderer.record(frame(), drawable);
    renderer.record(frame(), drawable);
    expect(writesTo(device, renderer.lightBuffer)).toHaveLength(1);

    renderer.setLight({ intensity: 3 });
    renderer.record(frame(), drawable);
    const writes = writesTo(device, renderer.lightBuffer);
    expect(writes).toHaveLength(2);
    expect(writes[1][2][7]).toBe(3);

    renderer.setLight({ intensity: 3 }); // same values again
    renderer.record(frame(), drawable);
    expect(writesTo(device, renderer.lightBuffer)).toHaveLength(2);
  });

  test('rewrites the shadow uniforms after setLight, and skips them while unchanged', () => {
    const { device } = deviceHarness();
    const computePass = {
      setPipeline: jest.fn(), setBindGroup: jest.fn(), dispatchWorkgroups: jest.fn(), end: jest.fn(),
    };
    const drawable = {
      kind: 'mesh',
      vertexCount: 3,
      primitives: [{
        buffers: meshBuffers('shadow-upload'), texture: null, indexCount: 3, indexFormat: 'uint16',
        material: { baseColor: [1, 1, 1, 1] }, worldMatrix: createIdentityMatrix(),
      }],
      rayTracing: { preparedRayScene: triangleRayScene(), geometryRevision: 0, instanceRevision: 0 },
    };
    const renderer = new HybridShadowRenderer(device, 'bgra8unorm');
    renderer.setShaders('gbuffer shader', 'composite shader');
    renderer.setShadowShader('shadow shader');
    const frame = {
      device,
      encoder: {
        beginRenderPass: jest.fn(() => passHarness()),
        beginComputePass: jest.fn(() => computePass),
      },
      targetView: 'target',
      viewMatrix: createIdentityMatrix(),
      projectionMatrix: createIdentityMatrix(),
      width: 16,
      height: 8,
      sceneState: { modelViewMatrix: createIdentityMatrix() },
    };
    renderer.record(frame, drawable);
    renderer.record(frame, drawable);
    const writes = writesTo(device, renderer.shadowUniformBuffer);
    expect(writes).toHaveLength(1);
    expect(new Uint32Array(writes[0][2].buffer).slice(8, 11)).toEqual(new Uint32Array([16, 8, 1]));

    renderer.setLight({ type: 'point', position: [1, 2, 3] });
    renderer.record(frame, drawable);
    const next = writesTo(device, renderer.shadowUniformBuffer);
    expect(next).toHaveLength(2);
    expect([...next[1][2].subarray(0, 4)]).toEqual([1, 2, 3, 1]);

    renderer.setLight({ type: 'point', position: [1, 2, 3] });
    renderer.record(frame, drawable);
    expect(writesTo(device, renderer.shadowUniformBuffer)).toHaveLength(2);
  });
});
