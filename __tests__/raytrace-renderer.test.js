import fs from 'fs';
import path from 'path';
import { buildAccelerationStructures } from '../scripts/engine/raytracing/acceleration/acceleration-structure.js';
import { createCornellBoxScene } from '../scripts/engine/raytracing/core/cornell-box.js';
import { FRAME_UNIFORM_OFFSETS } from '../scripts/engine/raytracing/gpu/gpu-ray-layout.js';
import { RayTraceRenderer } from '../scripts/engine/renderers/raytrace-renderer.js';

const shaderSource = fs.readFileSync(path.join(process.cwd(), 'assets/shaders/raytrace.wgsl'), 'utf8');

function mockDevice() {
  return {
    limits: {
      maxStorageBuffersPerShaderStage: 8,
      maxStorageBufferBindingSize: 1 << 28,
      maxBufferSize: 1 << 28,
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
    createShaderModule: jest.fn((desc) => ({ desc })),
    createComputePipeline: jest.fn((desc) => ({ desc })),
    createRenderPipeline: jest.fn((desc) => ({ desc })),
    createCommandEncoder: jest.fn(),
  };
}

function mockEncoder(events = []) {
  const computePass = {
    setPipeline: jest.fn(),
    setBindGroup: jest.fn(),
    dispatchWorkgroups: jest.fn(),
    end: jest.fn(() => events.push('compute-end')),
  };
  const renderPass = {
    setPipeline: jest.fn(),
    setBindGroup: jest.fn(),
    draw: jest.fn(),
    end: jest.fn(() => events.push('render-end')),
  };
  return {
    encoder: {
      beginComputePass: jest.fn(() => { events.push('compute-begin'); return computePass; }),
      beginRenderPass: jest.fn(() => { events.push('render-begin'); return renderPass; }),
      copyBufferToBuffer: jest.fn(),
      clearBuffer: jest.fn(),
    },
    computePass,
    renderPass,
  };
}

function rayDrawable() {
  const scene = createCornellBoxScene();
  return {
    kind: 'raytrace',
    scene,
    acceleration: buildAccelerationStructures(scene),
    revisions: {
      geometryRevision: 0,
      instanceRevision: 0,
      materialRevision: 0,
      lightRevision: 0,
      cameraRevision: 0,
      settingsRevision: 0,
    },
  };
}

function camera() {
  return {
    eye: [0, 1, 3.2],
    target: [0, 1, 0],
    up: [0, 1, 0],
    getPosition() { return this.eye; },
  };
}

function frame(width, height, cameraValue = camera(), events = []) {
  const passes = mockEncoder(events);
  return {
    ...passes,
    frame: {
      device: null,
      encoder: passes.encoder,
      targetView: { target: true },
      camera: cameraValue,
      width,
      height,
    },
  };
}

describe('RayTraceRenderer', () => {
  beforeEach(() => {
    global.GPUBufferUsage = {
      MAP_READ: 0x0001, COPY_SRC: 0x0004, COPY_DST: 0x0008, UNIFORM: 0x0040, STORAGE: 0x0080,
    };
    global.GPUTextureUsage = {
      COPY_SRC: 0x01, TEXTURE_BINDING: 0x04, STORAGE_BINDING: 0x08, RENDER_ATTACHMENT: 0x10,
    };
    global.GPUShaderStage = { FRAGMENT: 0x02, COMPUTE: 0x04 };
    global.GPUMapMode = { READ: 0x01 };
  });

  test('prepares explicit pipelines and packed Cornell scene resources', () => {
    const device = mockDevice();
    const renderer = new RayTraceRenderer(device, 'bgra8unorm');
    renderer.init();
    renderer.setShader(shaderSource);
    renderer.prepare(rayDrawable());
    expect(device.createShaderModule).toHaveBeenCalledTimes(2);
    expect(device.createShaderModule.mock.calls[0][0].code).toContain('fn cs_raytrace');
    expect(device.createShaderModule.mock.calls[1][0].code).toContain('fn fs_display');
    expect(renderer.tracePipeline.desc.layout).toBe(renderer.layouts.tracePipeline);
    expect(renderer.displayPipeline.desc.layout).toBe(renderer.layouts.displayPipeline);
    expect(renderer.sceneResources.metadata).toMatchObject({ triangleCount: 14, instanceCount: 8 });
    expect(renderer.sceneBindGroup.desc.entries).toHaveLength(8);
  });

  test('records compute then display with ceil-divided dispatch dimensions', () => {
    const device = mockDevice();
    const renderer = new RayTraceRenderer(device, 'bgra8unorm');
    const drawable = rayDrawable();
    renderer.setShader(shaderSource);
    renderer.prepare(drawable);
    const events = [];
    const recorded = frame(17, 9, camera(), events);
    recorded.frame.device = device;
    renderer.record(recorded.frame, drawable);
    expect(events).toEqual(['compute-begin', 'compute-end', 'render-begin', 'render-end']);
    expect(recorded.computePass.dispatchWorkgroups).toHaveBeenCalledWith(3, 2);
    expect(recorded.computePass.setBindGroup).toHaveBeenNthCalledWith(1, 0, renderer.sceneBindGroup);
    expect(recorded.renderPass.draw).toHaveBeenCalledWith(3);
    expect(renderer.getStats()).toMatchObject({ spp: 1, triangleCount: 14, instanceCount: 8 });

    const uniformWrite = device.queue.writeBuffer.mock.calls.find(([buffer]) => buffer === renderer.frameResources.uniformBuffer);
    const uniforms = new DataView(uniformWrite[2]);
    expect(uniforms.getUint32(FRAME_UNIFORM_OFFSETS.dimensions + 8, true)).toBe(0);
    expect(uniforms.getUint32(FRAME_UNIFORM_OFFSETS.renderSettings, true)).toBe(4);
    expect(recorded.encoder.copyBufferToBuffer).toHaveBeenCalledWith(
      renderer.frameResources.diagnosticsBuffer,
      0,
      renderer.frameResources.diagnosticsReadbackBuffer,
      0,
      16,
    );
  });

  test('times the trace and display passes through the frame GPU timer when present', () => {
    const device = mockDevice();
    const renderer = new RayTraceRenderer(device, 'bgra8unorm');
    const drawable = rayDrawable();
    renderer.setShader(shaderSource);
    renderer.prepare(drawable);
    const recorded = frame(4, 4);
    recorded.frame.device = device;
    const spans = [];
    recorded.frame.gpuTimer = {
      span: jest.fn((name) => {
        spans.push(name);
        return { querySet: 'trace-queries', beginningOfPassWriteIndex: spans.length * 2 - 2, endOfPassWriteIndex: spans.length * 2 - 1 };
      }),
    };
    renderer.record(recorded.frame, drawable);
    expect(spans).toEqual(['trace', 'display']);
    expect(recorded.encoder.beginComputePass.mock.calls[0][0]).toMatchObject({
      timestampWrites: { querySet: 'trace-queries', beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
    });
    expect(recorded.encoder.beginRenderPass.mock.calls[0][0]).toMatchObject({
      timestampWrites: { querySet: 'trace-queries', beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 },
    });
  });

  test('omits timestampWrites when the frame has no GPU timer or the timer returns no span', () => {
    const device = mockDevice();
    const renderer = new RayTraceRenderer(device, 'bgra8unorm');
    const drawable = rayDrawable();
    renderer.setShader(shaderSource);
    renderer.prepare(drawable);
    const recorded = frame(4, 4);
    recorded.frame.device = device;
    recorded.frame.gpuTimer = { span: jest.fn(() => null) };
    renderer.record(recorded.frame, drawable);
    expect(recorded.encoder.beginComputePass.mock.calls[0][0]).not.toHaveProperty('timestampWrites');
    expect(recorded.encoder.beginRenderPass.mock.calls[0][0]).not.toHaveProperty('timestampWrites');
  });

  test('accumulates samples-per-frame and resets for every explicit revision field', () => {
    const device = mockDevice();
    const renderer = new RayTraceRenderer(device, 'bgra8unorm');
    const drawable = rayDrawable();
    renderer.setShader(shaderSource);
    renderer.prepare(drawable);
    renderer.setSettings({ maxBounces: 6, samplesPerFrame: 2 });
    const recorded = frame(12, 10);
    recorded.frame.device = device;

    renderer.record(recorded.frame, drawable);
    renderer.record(recorded.frame, drawable);
    expect(renderer.getStats().spp).toBe(4);
    const frameWrites = device.queue.writeBuffer.mock.calls.filter(([buffer]) => buffer === renderer.frameResources.uniformBuffer);
    const secondUniforms = new DataView(frameWrites.at(-1)[2]);
    expect(secondUniforms.getUint32(FRAME_UNIFORM_OFFSETS.dimensions + 8, true)).toBe(2);
    expect(secondUniforms.getUint32(FRAME_UNIFORM_OFFSETS.renderSettings, true)).toBe(6);
    expect(secondUniforms.getUint32(FRAME_UNIFORM_OFFSETS.renderSettings + 4, true)).toBe(2);

    for (const field of [
      'geometryRevision', 'instanceRevision', 'materialRevision',
      'lightRevision', 'cameraRevision', 'settingsRevision',
    ]) {
      drawable.revisions[field] += 1;
      renderer.record(recorded.frame, drawable);
      expect(renderer.getStats().spp).toBe(2);
    }
  });

  test('reads padded rgba32float accumulation into tightly packed float32 values', async () => {
    const device = mockDevice();
    device.queue.submit = jest.fn();
    const renderer = new RayTraceRenderer(device, 'bgra8unorm');
    const drawable = rayDrawable();
    renderer.setShader(shaderSource);
    renderer.prepare(drawable);
    const recorded = frame(1, 1);
    recorded.frame.device = device;
    renderer.record(recorded.frame, drawable);

    const mapped = new Float32Array(64);
    mapped.set([1, 0.5, 0, 1]);
    const readback = {
      size: 256,
      mapAsync: jest.fn(async () => {}),
      getMappedRange: jest.fn(() => mapped.buffer),
      unmap: jest.fn(),
      destroy: jest.fn(),
    };
    device.createBuffer.mockImplementationOnce(() => readback);
    const copyEncoder = {
      copyTextureToBuffer: jest.fn(),
      finish: jest.fn(() => ({ commands: true })),
    };
    device.createCommandEncoder.mockReturnValue(copyEncoder);
    const result = await renderer.readAccumulation();
    expect([...result.data]).toEqual([1, 0.5, 0, 1]);
    expect(result).toMatchObject({ width: 1, height: 1, spp: 1 });
    expect(copyEncoder.copyTextureToBuffer.mock.calls[0][1]).toMatchObject({ bytesPerRow: 256, rowsPerImage: 1 });
    expect(readback.unmap).toHaveBeenCalledTimes(1);
    expect(readback.destroy).toHaveBeenCalledTimes(1);
  });

  test('strips 256-byte row padding when reading a multi-row rgba32float accumulation', async () => {
    const device = mockDevice();
    device.queue.submit = jest.fn();
    const renderer = new RayTraceRenderer(device, 'bgra8unorm');
    const drawable = rayDrawable();
    renderer.setShader(shaderSource);
    renderer.prepare(drawable);
    const recorded = frame(17, 2);
    recorded.frame.device = device;
    renderer.record(recorded.frame, drawable);

    // 17 texels x 16 bytes = 272 bytes, padded to 512 bytes per row (128 float32 per row).
    const mapped = new Float32Array(256);
    for (let x = 0; x < 17; x += 1) {
      mapped.set([x, 0, 0, 1], x * 4);
      mapped.set([100 + x, 0, 0, 1], 128 + x * 4);
    }
    const readback = {
      size: 1024,
      mapAsync: jest.fn(async () => {}),
      getMappedRange: jest.fn(() => mapped.buffer),
      unmap: jest.fn(),
      destroy: jest.fn(),
    };
    device.createBuffer.mockImplementationOnce(() => readback);
    device.createCommandEncoder.mockReturnValue({
      copyTextureToBuffer: jest.fn(),
      finish: jest.fn(() => ({ commands: true })),
    });
    const result = await renderer.readAccumulation();
    expect(result.data).toHaveLength(17 * 2 * 4);
    expect(result.data[4 * 16]).toBe(16);
    expect(result.data[17 * 4]).toBe(100);
    expect(result.data[17 * 4 + 4 * 16]).toBe(116);
  });

  test('maps copied diagnostic counters without blocking record()', async () => {
    const device = mockDevice();
    const renderer = new RayTraceRenderer(device, 'bgra8unorm');
    const drawable = rayDrawable();
    renderer.setShader(shaderSource);
    renderer.prepare(drawable);
    const recorded = frame(4, 4);
    recorded.frame.device = device;
    renderer.record(recorded.frame, drawable);

    const diagnostics = renderer.frameResources.diagnosticsReadbackBuffer;
    diagnostics.mapState = 'unmapped';
    diagnostics.mapAsync = jest.fn(async () => { diagnostics.mapState = 'mapped'; });
    diagnostics.getMappedRange = jest.fn(() => new Uint32Array([2, 3, 40, 0]).buffer);
    diagnostics.unmap = jest.fn(() => { diagnostics.mapState = 'unmapped'; });
    await expect(renderer.readDiagnostics()).resolves.toEqual({ stackOverflows: 2, nonFinite: 3, rays: 40 });
    expect(renderer.getStats().diagnostics).toEqual({ stackOverflows: 2, nonFinite: 3, rays: 40 });
  });

  test('resizes accumulation targets and resets samples on camera/settings changes', () => {
    const device = mockDevice();
    const renderer = new RayTraceRenderer(device, 'bgra8unorm');
    const drawable = rayDrawable();
    renderer.setShader(shaderSource);
    renderer.prepare(drawable);

    const first = frame(16, 8);
    first.frame.device = device;
    renderer.record(first.frame, drawable);
    renderer.record(first.frame, drawable);
    expect(renderer.getStats().spp).toBe(2);
    const firstTextures = [...renderer.accumulationTargets.textures];

    const movedCamera = camera();
    movedCamera.eye = [0.1, 1, 3.2];
    const moved = frame(16, 8, movedCamera);
    moved.frame.device = device;
    renderer.record(moved.frame, drawable);
    expect(renderer.getStats().spp).toBe(1);

    const resized = frame(32, 20, movedCamera);
    resized.frame.device = device;
    renderer.record(resized.frame, drawable);
    expect(renderer.getStats().spp).toBe(1);
    firstTextures.forEach((texture) => expect(texture.destroy).toHaveBeenCalledTimes(1));

    renderer.setSettings({ exposure: 1.5 });
    expect(renderer.getStats().spp).toBe(0);
    renderer.record(resized.frame, drawable);
    const frameWrites = device.queue.writeBuffer.mock.calls.filter(([buffer]) => buffer === renderer.frameResources.uniformBuffer);
    expect(new DataView(frameWrites.at(-1)[2]).getUint32(FRAME_UNIFORM_OFFSETS.dimensions + 8, true)).toBe(0);
  });

  test('stops tracing at maxSamples, keeps displaying the latest result, and truncates the last batch', () => {
    const device = mockDevice();
    const renderer = new RayTraceRenderer(device, 'bgra8unorm');
    const drawable = rayDrawable();
    renderer.setShader(shaderSource);
    renderer.prepare(drawable);
    renderer.setSettings({ samplesPerFrame: 2, maxSamples: 5 });
    const recordFrame = () => {
      const events = [];
      const recorded = frame(4, 4, camera(), events);
      recorded.frame.device = device;
      renderer.record(recorded.frame, drawable);
      return { events, ...recorded };
    };
    const uniformsOf = (recorded) => {
      const write = device.queue.writeBuffer.mock.calls.filter(([buffer]) => buffer === renderer.frameResources.uniformBuffer).at(-1);
      return new DataView(write[2]);
    };

    expect(recordFrame().computePass.dispatchWorkgroups).toHaveBeenCalledTimes(1);
    expect(renderer.getStats()).toMatchObject({ spp: 2, sppCap: 5 });
    recordFrame();
    expect(renderer.getStats().spp).toBe(4);

    const truncated = recordFrame();
    expect(uniformsOf(truncated).getUint32(FRAME_UNIFORM_OFFSETS.renderSettings + 4, true)).toBe(1);
    expect(renderer.getStats().spp).toBe(5);
    expect(truncated.encoder.clearBuffer).toHaveBeenCalledWith(renderer.frameResources.diagnosticsBuffer, 0, 16);

    const capped = recordFrame();
    expect(capped.events).toEqual(['render-begin', 'render-end']);
    expect(capped.encoder.beginComputePass).not.toHaveBeenCalled();
    expect(capped.encoder.copyBufferToBuffer).not.toHaveBeenCalled();
    expect(renderer.getStats().spp).toBe(5);
    expect(capped.renderPass.setBindGroup).toHaveBeenCalledWith(0, renderer.displayBindGroups[1]);
    expect(truncated.renderPass.setBindGroup).toHaveBeenCalledWith(0, renderer.displayBindGroups[1]);
  });

  test('lowering maxSamples stops immediately, while changing only the cap never resets accumulation', () => {
    const device = mockDevice();
    const renderer = new RayTraceRenderer(device, 'bgra8unorm');
    const drawable = rayDrawable();
    renderer.setShader(shaderSource);
    renderer.prepare(drawable);
    const recorded = frame(4, 4);
    recorded.frame.device = device;
    for (let index = 0; index < 4; index += 1) renderer.record(recorded.frame, drawable);
    expect(renderer.getStats().spp).toBe(4);

    const resetSpy = jest.spyOn(renderer, 'resetAccumulation');
    renderer.setSettings({ maxSamples: 3 });
    expect(resetSpy).not.toHaveBeenCalled();
    expect(renderer.getStats()).toMatchObject({ spp: 4, sppCap: 3 });

    const events = [];
    const after = frame(4, 4, camera(), events);
    after.frame.device = device;
    renderer.record(after.frame, drawable);
    expect(after.encoder.beginComputePass).not.toHaveBeenCalled();
    expect(renderer.getStats().spp).toBe(4);
  });

  test('raising maxSamples resumes from the current count without a reset', () => {
    const device = mockDevice();
    const renderer = new RayTraceRenderer(device, 'bgra8unorm');
    const drawable = rayDrawable();
    renderer.setShader(shaderSource);
    renderer.prepare(drawable);
    renderer.setSettings({ maxSamples: 2 });
    const recorded = frame(4, 4);
    recorded.frame.device = device;
    for (let index = 0; index < 3; index += 1) renderer.record(recorded.frame, drawable);
    expect(renderer.getStats().spp).toBe(2);

    const resetSpy = jest.spyOn(renderer, 'resetAccumulation');
    renderer.setSettings({ maxSamples: 6 });
    expect(resetSpy).not.toHaveBeenCalled();
    expect(renderer.getStats().spp).toBe(2);

    renderer.record(recorded.frame, drawable);
    const frameWrites = device.queue.writeBuffer.mock.calls.filter(([buffer]) => buffer === renderer.frameResources.uniformBuffer);
    const resumed = new DataView(frameWrites.at(-1)[2]);
    expect(resumed.getUint32(FRAME_UNIFORM_OFFSETS.dimensions + 8, true)).toBe(2);
    expect(resumed.getUint32(FRAME_UNIFORM_OFFSETS.renderSettings + 4, true)).toBe(1);
    expect(renderer.getStats().spp).toBe(3);
    expect(resetSpy).not.toHaveBeenCalled();
  });

  test('validates maxSamples as an integer in [1, 100000] and still resets for other settings', () => {
    const device = mockDevice();
    const renderer = new RayTraceRenderer(device, 'bgra8unorm');
    const drawable = rayDrawable();
    renderer.setShader(shaderSource);
    renderer.prepare(drawable);
    for (const maxSamples of [0, 100001, 2.5, Number.NaN]) {
      expect(() => renderer.setSettings({ maxSamples })).toThrow(/maxSamples must be an integer in \[1, 100000\]/);
    }
    expect(renderer.getStats().sppCap).toBe(100000);

    const recorded = frame(4, 4);
    recorded.frame.device = device;
    renderer.record(recorded.frame, drawable);
    renderer.setSettings({ samplesPerFrame: 2 });
    expect(renderer.getStats().spp).toBe(0);
  });

  test('releases replaced scene buffers and destroys all owned resources once', () => {
    const device = mockDevice();
    const renderer = new RayTraceRenderer(device, 'bgra8unorm');
    const firstDrawable = rayDrawable();
    renderer.setShader(shaderSource);
    renderer.prepare(firstDrawable);
    const firstSceneBuffers = Object.values(renderer.sceneResources.buffers);
    const firstFrame = frame(8, 8);
    firstFrame.frame.device = device;
    renderer.record(firstFrame.frame, firstDrawable);

    const secondDrawable = rayDrawable();
    renderer.prepare(secondDrawable);
    firstSceneBuffers.forEach((buffer) => expect(buffer.destroy).toHaveBeenCalledTimes(1));
    const owned = [
      ...Object.values(renderer.sceneResources.buffers),
      renderer.frameResources.uniformBuffer,
      renderer.frameResources.diagnosticsBuffer,
      renderer.frameResources.diagnosticsReadbackBuffer,
      renderer.frameResources.displayUniformBuffer,
      ...renderer.accumulationTargets.textures,
    ];
    renderer.destroy();
    renderer.destroy();
    owned.forEach((resource) => expect(resource.destroy).toHaveBeenCalledTimes(1));
  });

  test('shader mirrors packed layouts and contains primary, shadow, and display stages', () => {
    expect(shaderSource).toMatch(/struct Vertex[\s\S]*position\s*:\s*vec4<f32>[\s\S]*normal\s*:\s*vec4<f32>/);
    expect(shaderSource).toMatch(/struct BvhNode[\s\S]*leftFirst\s*:\s*u32[\s\S]*primitiveCount\s*:\s*u32/);
    expect(shaderSource).toContain('@group(0) @binding(7) var<storage, read_write> diagnostics');
    expect(shaderSource).toContain('@compute @workgroup_size(8, 8, 1)');
    expect(shaderSource).toContain('intersectScene(shadowRay, epsilon, distance - epsilon, true)');
    expect(shaderSource).toContain('fn sampleCosineHemisphere');
    expect(shaderSource).toContain('if (bounce >= 2u)');
    expect(shaderSource).toContain('batchSampleSum');
    expect(shaderSource).toContain('fn fs_display');
    expect(shaderSource).toContain('texture_storage_2d<rgba32float, write>');
    expect(shaderSource).not.toContain('rgba16float');
    expect(shaderSource).not.toMatch(/average != average|throughput != throughput/);
    expect(shaderSource).toContain('fn isNonFinite(value : f32)');
  });

  test('tallies rays per invocation and issues one global rayCount atomic per workgroup', () => {
    const intersectScene = shaderSource.slice(
      shaderSource.indexOf('fn intersectScene('),
      shaderSource.indexOf('fn estimateDirect('),
    );
    const kernel = shaderSource.slice(
      shaderSource.indexOf('fn cs_raytrace('),
      shaderSource.indexOf('// === RAYTRACE DISPLAY SHADER ==='),
    );
    expect(intersectScene).not.toContain('diagnostics.rayCount');
    expect(intersectScene).toContain('privateRayCount += 1u;');
    expect(shaderSource).toContain('var<private> privateRayCount : u32;');
    expect(shaderSource).toContain('var<workgroup> workgroupRayCount : atomic<u32>;');
    expect(kernel).toContain('atomicAdd(&workgroupRayCount, privateRayCount);');
    expect(kernel.match(/atomicAdd\(&diagnostics\.rayCount/g)).toHaveLength(1);
    expect(kernel.match(/workgroupBarrier\(\)/g)).toHaveLength(2);
    expect(kernel).not.toMatch(/\breturn;/);
    const firstBarrier = kernel.indexOf('workgroupBarrier()');
    const inBoundsGuard = kernel.indexOf('if (pixel.x < frame.dimensions.x');
    const flushAdd = kernel.indexOf('atomicAdd(&workgroupRayCount, privateRayCount);');
    const flushBarrier = kernel.lastIndexOf('workgroupBarrier()');
    expect(firstBarrier).toBeLessThan(inBoundsGuard);
    expect(inBoundsGuard).toBeLessThan(flushAdd);
    expect(flushAdd).toBeLessThan(flushBarrier);
    expect(flushBarrier).toBeLessThan(kernel.indexOf('atomicAdd(&diagnostics.rayCount'));
  });
});
