import { buildAccelerationStructures } from '../scripts/engine/raytracing/acceleration/acceleration-structure.js';
import { createCornellBoxScene } from '../scripts/engine/raytracing/core/cornell-box.js';
import {
  ACCUMULATION_FORMAT,
  REQUIRED_STORAGE_BUFFERS_PER_STAGE,
  advanceAccumulationTargets,
  assertRayTracingDeviceSupport,
  clearGpuRayDiagnostics,
  createAccumulationTargets,
  createGpuRayAccumulationBindGroups,
  createGpuRayBindGroupLayouts,
  createGpuRayDisplayBindGroups,
  createGpuRayFrameResources,
  createGpuRaySceneBindGroup,
  createGpuRaySceneResources,
  destroyAccumulationTargets,
  destroyGpuRayFrameResources,
  destroyGpuRaySceneResources,
  getAccumulationPair,
  isNonFiniteFloat32,
  recordAccumulationClear,
  resizeAccumulationTargets,
  uploadGpuRayTlasAndInstances,
} from '../scripts/engine/raytracing/gpu/gpu-ray-helpers.js';
import { packGpuScene } from '../scripts/engine/raytracing/gpu/gpu-scene-packer.js';

function mockDevice(limits = {}) {
  const device = {
    limits: {
      maxStorageBuffersPerShaderStage: 8,
      maxStorageBufferBindingSize: 1 << 28,
      maxBufferSize: 1 << 28,
      ...limits,
    },
    queue: { writeBuffer: jest.fn() },
    createBuffer: jest.fn((desc) => ({ desc, size: desc.size, destroy: jest.fn() })),
    createTexture: jest.fn((desc) => {
      const texture = { desc, destroy: jest.fn() };
      texture.createView = jest.fn(() => ({ texture }));
      return texture;
    }),
    createBindGroupLayout: jest.fn((desc) => ({ desc })),
    createPipelineLayout: jest.fn((desc) => ({ desc })),
    createBindGroup: jest.fn((desc) => ({ desc })),
  };
  return device;
}

function packedCornell() {
  const scene = createCornellBoxScene();
  return packGpuScene(scene, buildAccelerationStructures(scene));
}

describe('GPU ray resource helpers', () => {
  beforeEach(() => {
    global.GPUBufferUsage = {
      MAP_READ: 0x0001,
      COPY_SRC: 0x0004,
      COPY_DST: 0x0008,
      UNIFORM: 0x0040,
      STORAGE: 0x0080,
    };
    global.GPUTextureUsage = {
      COPY_SRC: 0x01, TEXTURE_BINDING: 0x04, STORAGE_BINDING: 0x08, RENDER_ATTACHMENT: 0x10,
    };
    global.GPUShaderStage = { FRAGMENT: 0x02, COMPUTE: 0x04 };
  });

  test('rejects unsupported storage limits before allocating', () => {
    const device = mockDevice({ maxStorageBuffersPerShaderStage: REQUIRED_STORAGE_BUFFERS_PER_STAGE - 1 });
    expect(() => createGpuRaySceneResources(device, packedCornell())).toThrow(/requires 7 storage buffers/);
    expect(device.createBuffer).not.toHaveBeenCalled();

    const smallDevice = mockDevice({ maxStorageBufferBindingSize: 64 });
    expect(() => assertRayTracingDeviceSupport(smallDevice, packedCornell())).toThrow(/storage-buffer binding/);
  });

  test('creates aligned storage buffers, uploads logical bytes, and allocates empty dummies', () => {
    const device = mockDevice();
    const packed = packedCornell();
    const resources = createGpuRaySceneResources(device, packed);
    expect(device.createBuffer).toHaveBeenCalledTimes(6);
    expect(device.queue.writeBuffer).toHaveBeenCalledTimes(6);
    for (const buffer of Object.values(resources.buffers)) {
      expect(buffer.desc.size % 4).toBe(0);
      expect(buffer.desc.usage & GPUBufferUsage.STORAGE).toBeTruthy();
      expect(buffer.desc.usage & GPUBufferUsage.COPY_DST).toBeTruthy();
    }

    const emptyPacked = {
      buffers: Object.fromEntries(Object.keys(packed.buffers).map((name) => [name, new ArrayBuffer(0)])),
      metadata: { allocationByteLengths: packed.metadata.allocationByteLengths },
    };
    const emptyDevice = mockDevice();
    const emptyResources = createGpuRaySceneResources(emptyDevice, emptyPacked);
    expect(emptyDevice.queue.writeBuffer).not.toHaveBeenCalled();
    expect(Object.values(emptyResources.buffers).every((buffer) => buffer.size > 0)).toBe(true);
  });

  test('partial updates write only TLAS node/leaf prefixes and instances', () => {
    const device = mockDevice();
    const packed = packedCornell();
    const resources = createGpuRaySceneResources(device, packed);
    device.queue.writeBuffer.mockClear();
    const ranges = { nodeByteLength: 96, leafByteLength: 32, instanceByteLength: packed.buffers.instances.byteLength };
    uploadGpuRayTlasAndInstances(device, resources, packed, ranges);
    expect(device.queue.writeBuffer.mock.calls).toEqual([
      [resources.buffers.bvhNodes, 0, packed.buffers.bvhNodes, 0, 96],
      [resources.buffers.bvhLeafReferences, 0, packed.buffers.bvhLeafReferences, 0, 32],
      [resources.buffers.instances, 0, packed.buffers.instances, 0, packed.buffers.instances.byteLength],
    ]);
    expect(device.queue.writeBuffer.mock.calls.some(([buffer]) => buffer === resources.buffers.vertices)).toBe(false);
    expect(device.queue.writeBuffer.mock.calls.some(([buffer]) => buffer === resources.buffers.triangles)).toBe(false);
  });

  test('creates frame buffers with the required usage flags and clears diagnostics', () => {
    const device = mockDevice();
    const resources = createGpuRayFrameResources(device);
    expect(resources.uniformBuffer.desc.usage).toBe(GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    expect(resources.diagnosticsBuffer.desc.usage & GPUBufferUsage.STORAGE).toBeTruthy();
    expect(resources.diagnosticsBuffer.desc.usage & GPUBufferUsage.COPY_SRC).toBeTruthy();
    expect(resources.diagnosticsReadbackBuffer.desc.usage).toBe(GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    expect(resources.diagnosticsBuffer.desc.usage & GPUBufferUsage.COPY_DST).toBeTruthy();
    const encoder = { clearBuffer: jest.fn() };
    clearGpuRayDiagnostics(encoder, resources);
    expect(encoder.clearBuffer).toHaveBeenCalledWith(resources.diagnosticsBuffer, 0, 16);
    expect(device.queue.writeBuffer).not.toHaveBeenCalled();
  });

  test('ping-pongs, records a two-target clear, and replaces textures only on resize', () => {
    const device = mockDevice();
    const first = createAccumulationTargets(device, 320, 200);
    expect(ACCUMULATION_FORMAT).toBe('rgba32float');
    expect(first.textures[0].desc).toMatchObject({ size: [320, 200, 1], format: ACCUMULATION_FORMAT });
    expect(first.textures[0].desc.usage & GPUTextureUsage.STORAGE_BINDING).toBeTruthy();
    expect(first.textures[0].desc.usage & GPUTextureUsage.COPY_SRC).toBeTruthy();
    expect(getAccumulationPair(first)).toMatchObject({ readIndex: 0, writeIndex: 1 });
    expect(advanceAccumulationTargets(first)).toBe(1);

    const pass = { end: jest.fn() };
    const encoder = { beginRenderPass: jest.fn(() => pass) };
    recordAccumulationClear(encoder, first);
    expect(encoder.beginRenderPass.mock.calls[0][0].colorAttachments).toHaveLength(2);
    expect(pass.end).toHaveBeenCalledTimes(1);
    expect(first.readIndex).toBe(0);

    expect(resizeAccumulationTargets(device, first, 320, 200)).toBe(first);
    const second = resizeAccumulationTargets(device, first, 640, 400);
    first.textures.forEach((texture) => expect(texture.destroy).toHaveBeenCalledTimes(1));
    expect(second).not.toBe(first);
  });

  test('creates explicit layouts and bind groups with the documented resources', () => {
    const device = mockDevice();
    const layouts = createGpuRayBindGroupLayouts(device);
    expect(layouts.scene.desc.entries).toHaveLength(8);
    expect(layouts.scene.desc.entries[7]).toMatchObject({ binding: 7, buffer: { type: 'storage' } });
    expect(layouts.accumulation.desc.entries[1].storageTexture).toEqual({ access: 'write-only', format: ACCUMULATION_FORMAT });
    expect(layouts.tracePipeline.desc.bindGroupLayouts).toEqual([layouts.scene, layouts.accumulation]);

    const packed = packedCornell();
    const sceneResources = createGpuRaySceneResources(device, packed);
    const frameResources = createGpuRayFrameResources(device);
    const targets = createAccumulationTargets(device, 64, 32);
    const sceneGroup = createGpuRaySceneBindGroup(device, layouts.scene, sceneResources, frameResources);
    const accumulationGroups = createGpuRayAccumulationBindGroups(device, layouts.accumulation, targets);
    const displayGroups = createGpuRayDisplayBindGroups(device, layouts.display, targets, frameResources);
    expect(sceneGroup.desc.entries.map((entry) => entry.binding)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(sceneGroup.desc.entries[3].resource.buffer).toBe(sceneResources.buffers.bvhNodes);
    expect(accumulationGroups[0].desc.entries[0].resource).toBe(targets.views[0]);
    expect(accumulationGroups[0].desc.entries[1].resource).toBe(targets.views[1]);
    expect(displayGroups[1].desc.entries[0].resource).toBe(targets.views[1]);
  });

  test('resource cleanup is idempotent', () => {
    const device = mockDevice();
    const sceneResources = createGpuRaySceneResources(device, packedCornell());
    const frameResources = createGpuRayFrameResources(device);
    const targets = createAccumulationTargets(device, 16, 16);
    destroyGpuRaySceneResources(sceneResources);
    destroyGpuRaySceneResources(sceneResources);
    destroyGpuRayFrameResources(frameResources);
    destroyGpuRayFrameResources(frameResources);
    destroyAccumulationTargets(targets);
    destroyAccumulationTargets(targets);
    [...Object.values(sceneResources.buffers), frameResources.uniformBuffer, frameResources.diagnosticsBuffer,
      frameResources.diagnosticsReadbackBuffer, frameResources.displayUniformBuffer, ...targets.textures]
      .forEach((resource) => expect(resource.destroy).toHaveBeenCalledTimes(1));
  });
});

describe('non-finite bit test', () => {
  test.each([
    ['NaN', Number.NaN, true],
    ['+Infinity', Number.POSITIVE_INFINITY, true],
    ['-Infinity', Number.NEGATIVE_INFINITY, true],
    ['value above f32 max rounds to Infinity', 1e39, true],
    ['largest finite f32', 3.4028234663852886e38, false],
    ['zero', 0, false],
    ['negative zero', -0, false],
    ['smallest positive denormal', 2 ** -149, false],
    ['largest denormal', 2 ** -126 - 2 ** -149, false],
    ['smallest positive normal', 2 ** -126, false],
  ])('%s', (_label, value, expected) => {
    expect(isNonFiniteFloat32(value)).toBe(expected);
  });
});

describe('running-average accumulation precision', () => {
  const FRAMES = 20000;
  const TRUE_MEAN = 4.01;
  // Round-to-nearest-even into IEEE binary16, the rounding an rgba16float store applies.
  // Pure JS: Float16Array is not available on the Node 20 CI runner. Checked against
  // Float16Array on Node 24 over 200k values (0 mismatches).
  const roundHalfEven = (v) => {
    const f = Math.floor(v);
    const d = v - f;
    if (d > 0.5) return f + 1;
    if (d < 0.5) return f;
    return f % 2 === 0 ? f : f + 1;
  };
  const toF16 = (value) => {
    if (!Number.isFinite(value) || value === 0) return value;
    const a = Math.abs(value);
    let e = Math.floor(Math.log2(a));
    if (2 ** e > a) e -= 1;
    else if (2 ** (e + 1) <= a) e += 1;
    const quantum = 2 ** (Math.max(e, -14) - 10);
    const signed = roundHalfEven(a / quantum) * quantum;
    if (signed >= 65536) return value < 0 ? -Infinity : Infinity;
    return value < 0 ? -signed : signed;
  };
  const toF32 = (value) => Math.fround(value);

  // Mirrors cs_raytrace for one pixel with one sample per frame: f32 arithmetic in the shader,
  // then rounding to the accumulation storage format on every write.
  function runningAverage(quantise, sampleAt, frames) {
    let stored = 0;
    let lastChangeSample = 0;
    for (let index = 0; index < frames; index += 1) {
      const sampleCount = index + 1;
      const sample = sampleAt(index);
      const average = index === 0
        ? sample
        : toF32(toF32(toF32(stored * index) + sample) / sampleCount);
      const next = quantise(average);
      if (index === 0 || next !== stored) lastChangeSample = sampleCount;
      stored = next;
    }
    return { stored, lastChangeSample };
  }

  const alternating = (index) => (index % 2 ? 4.02 : 4.0);

  test('an f16 running average freezes once per-sample updates fall below half an f16 ulp', () => {
    const stalled = runningAverage(toF16, alternating, FRAMES);
    expect(stalled.lastChangeSample).toBeLessThanOrEqual(10);
    expect(Math.abs(stalled.stored - TRUE_MEAN)).toBeGreaterThan(1e-3);
  });

  test('an f32 running average keeps tracking the mean over the same sample count', () => {
    const tracked = runningAverage(toF32, alternating, FRAMES);
    expect(tracked.lastChangeSample).toBeGreaterThan(FRAMES / 2);
    expect(Math.abs(tracked.stored - TRUE_MEAN)).toBeLessThan(1e-3);
  });
});

