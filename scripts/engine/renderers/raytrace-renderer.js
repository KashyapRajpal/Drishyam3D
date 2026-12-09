import { Renderer } from './renderer.js';
import { createCameraFrame } from '../raytracing/core/camera-rays.js';
import {
    DIAGNOSTICS_SIZE,
    FRAME_FLAG_HAS_TLAS,
    packFrameUniforms,
} from '../raytracing/gpu/gpu-ray-layout.js';
import { packGpuScene } from '../raytracing/gpu/gpu-scene-packer.js';
import { DEFAULT_SAMPLE_CAP, MAX_SAMPLE_CAP, samplesThisFrame } from '../raytracing/core/sample-budget.js';
import {
    advanceAccumulationTargets,
    assertRayTracingDeviceSupport,
    clearGpuRayDiagnostics,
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
    resizeAccumulationTargets,
    uploadGpuRayFrameUniforms,
    uploadGpuRayTlasAndInstances,
} from '../raytracing/gpu/gpu-ray-helpers.js';

const WORKGROUP_SIZE = 8;
const DISPLAY_SHADER_MARKER = '// === RAYTRACE DISPLAY SHADER ===';
const MAX_BOUNCES = 16;
const MAX_SAMPLES_PER_FRAME = 16;
const CAMERA_KEY_LENGTH = 12;
const REVISION_FIELDS = Object.freeze([
    'geometryRevision',
    'instanceRevision',
    'materialRevision',
    'lightRevision',
    'cameraRevision',
    'settingsRevision',
]);
const DEFAULT_SETTINGS = Object.freeze({
    exposure: 1,
    environmentIntensity: 1,
    seed: 0x12345678,
    maxBounces: 4,
    samplesPerFrame: 1,
    maxSamples: DEFAULT_SAMPLE_CAP,
});

/** Writes width, height, eye, forward, up, and tan(fov/2) into a preallocated key. */
function writeCameraKey(target, cameraFrame, width, height) {
    target[0] = width;
    target[1] = height;
    target.set(cameraFrame.eye, 2);
    target.set(cameraFrame.forward, 5);
    target.set(cameraFrame.up, 8);
    target[11] = cameraFrame.tanHalfFovY;
    return target;
}

/** Element-wise equality with NaN equal to NaN, matching the former string-key comparison. */
function sameKey(a, b) {
    for (let index = 0; index < a.length; index += 1) {
        const x = a[index];
        const y = b[index];
        if (x !== y && !(x !== x && y !== y)) return false;
    }
    return true;
}

function firstLight(scene) {
    return scene.lights?.[0] || {
        type: 'rect',
        center: [0, 0, 0],
        u: [0, 0, 0],
        v: [0, 0, 0],
        color: [1, 1, 1],
        intensity: 0,
    };
}

function writeRevisionKey(target, revisions = {}) {
    for (let index = 0; index < REVISION_FIELDS.length; index += 1) {
        const field = REVISION_FIELDS[index];
        const value = revisions[field] ?? 0;
        if (!Number.isInteger(value) || value < 0) throw new Error(`${field} must be a non-negative integer.`);
        target[index] = value;
    }
    return target;
}

/** WebGPU primary visibility, direct lighting, hard shadows, and display pass. */
export class RayTraceRenderer extends Renderer {
    get kind() { return 'raytrace'; }

    constructor(device, format) {
        super(device, format);
        this.layouts = null;
        this.frameResources = null;
        this.sceneResources = null;
        this.packedScene = null;
        this.drawable = null;
        this.tracePipeline = null;
        this.displayPipeline = null;
        this.sceneBindGroup = null;
        this.accumulationTargets = null;
        this.accumulationBindGroups = null;
        this.displayBindGroups = null;
        this.settings = { ...DEFAULT_SETTINGS };
        this.sampleCount = 0;
        this.cameraKey = new Float64Array(CAMERA_KEY_LENGTH);
        this.lastCameraKey = new Float64Array(CAMERA_KEY_LENGTH);
        this.hasLastCameraKey = false;
        this.revisionKey = new Float64Array(REVISION_FIELDS.length);
        this.lastRevisionKey = new Float64Array(REVISION_FIELDS.length);
        this.hasLastRevisionKey = false;
        this.displayUniforms = new Float32Array(4);
        this.diagnostics = { stackOverflows: 0, nonFinite: 0, rays: 0 };
        this.initialized = false;
        this.destroyed = false;
    }

    init() {
        if (this.initialized) return;
        if (this.destroyed) throw new Error('Cannot initialize a destroyed ray tracing renderer.');
        assertRayTracingDeviceSupport(this.device);
        this.layouts = createGpuRayBindGroupLayouts(this.device);
        this.frameResources = createGpuRayFrameResources(this.device);
        this.initialized = true;
    }

    setShader(wgslSource) {
        if (!wgslSource) return;
        if (!this.initialized) this.init();
        const sections = wgslSource.split(DISPLAY_SHADER_MARKER);
        if (sections.length !== 2 || !sections[0].trim() || !sections[1].trim()) {
            throw new Error(`Ray tracing WGSL must contain one '${DISPLAY_SHADER_MARKER}' marker.`);
        }
        const traceModule = this.device.createShaderModule({ label: 'Ray tracing compute shader', code: sections[0] });
        const displayModule = this.device.createShaderModule({ label: 'Ray tracing display shader', code: sections[1] });
        this.tracePipeline = this.device.createComputePipeline({
            label: 'Ray tracing compute pipeline',
            layout: this.layouts.tracePipeline,
            compute: { module: traceModule, entryPoint: 'cs_raytrace' },
        });
        this.displayPipeline = this.device.createRenderPipeline({
            label: 'Ray tracing display pipeline',
            layout: this.layouts.displayPipeline,
            vertex: { module: displayModule, entryPoint: 'vs_fullscreen' },
            fragment: { module: displayModule, entryPoint: 'fs_display', targets: [{ format: this.format }] },
            primitive: { topology: 'triangle-list' },
        });
        this.rebuildBindGroups();
    }

    setShaders(wgslSource) {
        this.setShader(wgslSource);
    }

    setSettings(partial = {}) {
        const next = { ...this.settings, ...partial };
        for (const field of ['exposure', 'environmentIntensity']) {
            if (!Number.isFinite(next[field]) || next[field] < 0) throw new Error(`${field} must be a non-negative finite number.`);
        }
        if (!Number.isInteger(next.seed) || next.seed < 0 || next.seed > 0xffffffff) {
            throw new Error('seed must fit u32.');
        }
        if (!Number.isInteger(next.maxBounces) || next.maxBounces < 1 || next.maxBounces > MAX_BOUNCES) {
            throw new Error(`maxBounces must be an integer in [1, ${MAX_BOUNCES}].`);
        }
        if (!Number.isInteger(next.samplesPerFrame)
            || next.samplesPerFrame < 1
            || next.samplesPerFrame > MAX_SAMPLES_PER_FRAME) {
            throw new Error(`samplesPerFrame must be an integer in [1, ${MAX_SAMPLES_PER_FRAME}].`);
        }
        if (!Number.isInteger(next.maxSamples) || next.maxSamples < 1 || next.maxSamples > MAX_SAMPLE_CAP) {
            throw new Error(`maxSamples must be an integer in [1, ${MAX_SAMPLE_CAP}].`);
        }
        // maxSamples only gates how many samples are traced; changing it keeps the running average.
        const changed = Object.keys(next).some((key) => key !== 'maxSamples' && next[key] !== this.settings[key]);
        this.settings = next;
        if (changed) this.resetAccumulation();
    }

    prepare(drawable) {
        if (this.destroyed) throw new Error('Cannot prepare a destroyed ray tracing renderer.');
        if (!drawable || drawable.kind !== this.kind || !drawable.scene || !drawable.acceleration) return;
        if (!this.initialized) this.init();
        if (drawable === this.drawable && this.sceneResources) return;
        this.releaseDrawable(this.drawable);
        const packed = drawable.packedScene || packGpuScene(drawable.scene, drawable.acceleration);
        this.sceneResources = createGpuRaySceneResources(this.device, packed);
        this.packedScene = packed;
        this.drawable = drawable;
        this.sceneBindGroup = createGpuRaySceneBindGroup(
            this.device,
            this.layouts.scene,
            this.sceneResources,
            this.frameResources,
        );
        this.resetAccumulation();
    }

    /** Applies an already-packed transform-only update without replacing static buffers. */
    updateTlasAndInstances(drawable, packed, ranges) {
        if (drawable !== this.drawable || !this.sceneResources) {
            throw new Error('TLAS update requires the currently prepared ray drawable.');
        }
        uploadGpuRayTlasAndInstances(this.device, this.sceneResources, packed, ranges);
        this.packedScene = packed;
        this.resetAccumulation();
    }

    resetAccumulation() {
        this.sampleCount = 0;
        this.hasLastCameraKey = false;
        this.hasLastRevisionKey = false;
        if (this.accumulationTargets && !this.accumulationTargets.destroyed) {
            this.accumulationTargets.readIndex = 0;
        }
    }

    rebuildBindGroups() {
        if (!this.accumulationTargets || !this.tracePipeline || !this.displayPipeline) return;
        this.accumulationBindGroups = createGpuRayAccumulationBindGroups(
            this.device,
            this.layouts.accumulation,
            this.accumulationTargets,
        );
        this.displayBindGroups = createGpuRayDisplayBindGroups(
            this.device,
            this.layouts.display,
            this.accumulationTargets,
            this.frameResources,
        );
    }

    ensureAccumulation(width, height) {
        const previous = this.accumulationTargets;
        this.accumulationTargets = resizeAccumulationTargets(this.device, previous, width, height);
        if (this.accumulationTargets !== previous) {
            this.sampleCount = 0;
            this.hasLastCameraKey = false;
            this.rebuildBindGroups();
        }
    }

    record(frame, drawable) {
        if (this.destroyed || drawable !== this.drawable || !this.sceneResources) return;
        if (!this.tracePipeline || !this.displayPipeline) return;
        const { device, encoder, targetView, camera, width, height } = frame;
        if (!(width > 0 && height > 0)) return;
        this.ensureAccumulation(width, height);
        const scene = drawable.scene;
        const cameraFrame = createCameraFrame({
            eye: camera.getPosition(),
            target: camera.target,
            up: camera.up,
            fovY: scene.camera?.fovY || 45 * Math.PI / 180,
            aspect: width / height,
        });
        const nextCameraKey = writeCameraKey(this.cameraKey, cameraFrame, width, height);
        const nextRevisionKey = writeRevisionKey(this.revisionKey, drawable.revisions);
        if ((this.hasLastCameraKey && !sameKey(this.lastCameraKey, nextCameraKey))
            || (this.hasLastRevisionKey && !sameKey(this.lastRevisionKey, nextRevisionKey))) {
            this.sampleCount = 0;
            this.accumulationTargets.readIndex = 0;
        }
        this.lastCameraKey.set(nextCameraKey);
        this.hasLastCameraKey = true;
        this.lastRevisionKey.set(nextRevisionKey);
        this.hasLastRevisionKey = true;

        // Zero when the cap is reached: no trace and no ping-pong advance, so the display
        // below keeps showing the latest accumulated result (readIndex always points at it).
        const traced = samplesThisFrame(this.sampleCount, this.settings.samplesPerFrame, this.settings.maxSamples);
        const pair = getAccumulationPair(this.accumulationTargets);
        if (traced > 0) {
            const light = firstLight(scene);
            const uniforms = packFrameUniforms({
                cameraFrame,
                width,
                height,
                sampleIndex: this.sampleCount,
                frameSeed: this.settings.seed,
                maxBounces: this.settings.maxBounces,
                samplesPerFrame: traced,
                lightType: light.type || 'rect',
                flags: this.packedScene.metadata.tlasNodeCount > 0 ? FRAME_FLAG_HAS_TLAS : 0,
                rayEpsilon: 1e-4 * Math.max(1, scene.bounds?.radius || 0),
                exposure: this.settings.exposure,
                environmentIntensity: this.settings.environmentIntensity,
                environment: scene.environment?.color || [0, 0, 0],
                light,
            });
            uploadGpuRayFrameUniforms(device, this.frameResources, uniforms);
            clearGpuRayDiagnostics(encoder, this.frameResources);
            const traceTs = frame.gpuTimer?.span('trace');
            const compute = encoder.beginComputePass({
                label: 'Ray tracing direct-light pass',
                ...(traceTs ? { timestampWrites: traceTs } : {}),
            });
            compute.setPipeline(this.tracePipeline);
            compute.setBindGroup(0, this.sceneBindGroup);
            compute.setBindGroup(1, this.accumulationBindGroups[pair.readIndex]);
            compute.dispatchWorkgroups(Math.ceil(width / WORKGROUP_SIZE), Math.ceil(height / WORKGROUP_SIZE));
            compute.end();
            const diagnosticsMapState = this.frameResources.diagnosticsReadbackBuffer.mapState;
            if (encoder.copyBufferToBuffer && (diagnosticsMapState == null || diagnosticsMapState === 'unmapped')) {
                encoder.copyBufferToBuffer(
                    this.frameResources.diagnosticsBuffer,
                    0,
                    this.frameResources.diagnosticsReadbackBuffer,
                    0,
                    DIAGNOSTICS_SIZE,
                );
            }
        }

        this.displayUniforms[0] = this.settings.exposure;
        device.queue.writeBuffer(this.frameResources.displayUniformBuffer, 0, this.displayUniforms);
        const displayTs = frame.gpuTimer?.span('display');
        const display = encoder.beginRenderPass({
            label: 'Ray tracing display pass',
            ...(displayTs ? { timestampWrites: displayTs } : {}),
            colorAttachments: [{
                view: targetView,
                clearValue: { r: 0, g: 0, b: 0, a: 1 },
                loadOp: 'clear',
                storeOp: 'store',
            }],
        });
        display.setPipeline(this.displayPipeline);
        display.setBindGroup(0, this.displayBindGroups[traced > 0 ? pair.writeIndex : pair.readIndex]);
        display.draw(3);
        display.end();

        if (traced > 0) {
            advanceAccumulationTargets(this.accumulationTargets);
            this.sampleCount += traced;
        }
    }

    async readDiagnostics() {
        const buffer = this.frameResources?.diagnosticsReadbackBuffer;
        if (!buffer?.mapAsync || buffer.mapState === 'pending' || buffer.mapState === 'mapped') {
            return { ...this.diagnostics };
        }
        await buffer.mapAsync(GPUMapMode.READ);
        const values = new Uint32Array(buffer.getMappedRange()).slice(0, DIAGNOSTICS_SIZE / 4);
        buffer.unmap();
        this.diagnostics = {
            stackOverflows: values[0],
            nonFinite: values[1],
            rays: values[2],
        };
        return { ...this.diagnostics };
    }

    /** Deterministic rgba32float readback hook used by GPU/CPU parity tests. */
    async readAccumulation() {
        if (!this.accumulationTargets || this.sampleCount === 0) {
            throw new Error('No ray tracing accumulation is available to read.');
        }
        const { width, height, textures, readIndex } = this.accumulationTargets;
        const unpaddedBytesPerRow = width * 16;
        const bytesPerRow = Math.ceil(unpaddedBytesPerRow / 256) * 256;
        const readback = this.device.createBuffer({
            label: 'Ray tracing accumulation readback',
            size: bytesPerRow * height,
            usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        let mapped = false;
        try {
            const encoder = this.device.createCommandEncoder({ label: 'Ray tracing accumulation readback' });
            encoder.copyTextureToBuffer(
                { texture: textures[readIndex] },
                { buffer: readback, bytesPerRow, rowsPerImage: height },
                [width, height, 1],
            );
            this.device.queue.submit([encoder.finish()]);
            await readback.mapAsync(GPUMapMode.READ);
            mapped = true;
            const source = new Float32Array(readback.getMappedRange());
            const sourceRowStride = bytesPerRow / 4;
            const rowLength = width * 4;
            const data = new Float32Array(width * height * 4);
            for (let y = 0; y < height; y += 1) {
                data.set(source.subarray(y * sourceRowStride, y * sourceRowStride + rowLength), y * rowLength);
            }
            return { width, height, spp: this.sampleCount, data };
        } finally {
            if (mapped) readback.unmap();
            readback.destroy();
        }
    }

    getStats() {
        return {
            backend: 'webgpu',
            renderMode: 'raytrace-gpu',
            drawableKind: this.drawable ? 'raytrace' : 'none',
            spp: this.sampleCount,
            sppCap: this.settings.maxSamples,
            triangleCount: this.packedScene?.metadata?.triangleCount || 0,
            instanceCount: this.packedScene?.metadata?.instanceCount || 0,
            diagnostics: { ...this.diagnostics },
        };
    }

    releaseDrawable(drawable) {
        if (!this.drawable || (drawable && drawable !== this.drawable)) return;
        destroyGpuRaySceneResources(this.sceneResources);
        this.sceneResources = null;
        this.packedScene = null;
        this.sceneBindGroup = null;
        this.drawable = null;
        this.resetAccumulation();
    }

    destroy() {
        if (this.destroyed) return;
        this.releaseDrawable(this.drawable);
        destroyAccumulationTargets(this.accumulationTargets);
        destroyGpuRayFrameResources(this.frameResources);
        this.accumulationTargets = null;
        this.accumulationBindGroups = null;
        this.displayBindGroups = null;
        this.frameResources = null;
        this.tracePipeline = null;
        this.displayPipeline = null;
        this.destroyed = true;
    }
}
