/**
 * @file WebGPU engine facade — mirrors the public API of webgl-facade.js.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 */

import { Camera } from './camera.js';
import { compileUserScript } from './script-runtime.js';
import { generateCubeData, generateSphereData, resolveTextureUrl } from './geometry.js';
import {
    initWebGPU,
    createRenderPipeline,
    createVertexBuffer,
    createIndexBuffer,
    createTextureFromUrl,
    createTextureFromImageBitmap,
    normalizePowerPreference,
    composeWgsl,
    formatAdapterLabel,
} from './webgpu-helpers.js';
import {
    createSplatStorageBuffer,
    createShStorageBuffer,
    packShCoeffs,
    fitShDegree,
    withSplatSh,
    mirrorPackedSplatsY,
    mirrorShCoeffsY,
    packedSplatCenters,
} from './splat-helpers.js';
import { buildCullGrid } from './ordering/culled-reduction.js';
import { createWebGPUScene } from './webgpu-scene.js';
import { DEFAULT_SPLAT_RELIGHT, mergeSplatRelight } from './splat-relight.js';
import { buildAccelerationStructures, updateAccelerationStructures } from './raytracing/acceleration/acceleration-structure.js';
import { createCornellBoxScene } from './raytracing/core/cornell-box.js';
import { prepareRayScene } from './raytracing/core/ray-scene.js';
import { packGpuScene, repackGpuTlasAndInstances } from './raytracing/gpu/gpu-scene-packer.js';

const RAY_REVISION_FIELDS = Object.freeze([
    'geometryRevision',
    'instanceRevision',
    'materialRevision',
    'lightRevision',
    'cameraRevision',
    'settingsRevision',
]);

function normalizeRayRevisions(next = {}, previous = {}) {
    return Object.fromEntries(RAY_REVISION_FIELDS.map((field) => {
        const value = next[field] ?? previous[field] ?? 0;
        if (!Number.isInteger(value) || value < 0) throw new Error(`${field} must be a non-negative integer.`);
        return [field, value];
    }));
}

function isPreparedRayScene(scene) {
    return !!scene
        && scene.geometries?.every((geometry) => geometry.bounds && geometry.positions instanceof Float32Array)
        && scene.instances?.every((instance) => instance.inverseWorldMatrix?.length === 16)
        && scene.bounds;
}

function cameraPoseFromRayScene(camera, sceneCamera) {
    if (!sceneCamera) return;
    const delta = sceneCamera.eye.map((value, axis) => value - sceneCamera.target[axis]);
    const zoom = Math.hypot(...delta);
    camera.target = [...sceneCamera.target];
    camera.up = [...sceneCamera.up];
    camera.minZoom = Math.max(0.1, zoom * 0.1);
    camera.maxZoom = Math.max(20, zoom * 10);
    camera.setPose(Math.asin(delta[1] / zoom), Math.atan2(delta[0], delta[2]), zoom);
}

export function buildDrawableFromData(device, data, texture = null, name = 'drawable') {
    return {
        buffers: {
            position: createVertexBuffer(device, data.positions),
            normal:   createVertexBuffer(device, data.normals),
            texCoord: createVertexBuffer(device, data.texCoords),
            indices:  createIndexBuffer(device, data.indices),
        },
        kind: 'mesh',
        texture,
        vertexCount: data.vertexCount,
        indexFormat: data.indexFormat ?? 'uint16',
        _debug: { name },
    };
}

/**
 * Returns a backend-agnostic shape factory for WebGPU.
 * Mirrors the shape creation surface used by the UI layer.
 */
export function createWebGPUGeometryFactory(device, textureUrl) {
    async function loadTexture() {
        if (!textureUrl) {
            const { baseUrl } = resolveTextureUrl();
            textureUrl = baseUrl;
        }
        return createTextureFromUrl(device, textureUrl);
    }

    return {
        createCube() {
            return buildDrawableFromData(device, generateCubeData(), null, 'cube');
        },
        async createTexturedCube() {
            try {
                const texture = await loadTexture();
                return buildDrawableFromData(device, generateCubeData(), texture, 'textured cube');
            } catch (e) {
                console.error('Failed to load texture, falling back to untextured cube:', e);
                return buildDrawableFromData(device, generateCubeData(), null, 'cube');
            }
        },
        createSphere() {
            return buildDrawableFromData(device, generateSphereData(), null, 'sphere');
        },
        async createTexturedSphere() {
            try {
                const texture = await loadTexture();
                return buildDrawableFromData(device, generateSphereData(), texture, 'textured sphere');
            } catch (e) {
                console.error('Failed to load texture, falling back to untextured sphere:', e);
                return buildDrawableFromData(device, generateSphereData(), null, 'sphere');
            }
        },
    };
}

export async function initWebGPUEngine({ canvas, shaderSources, scriptSource, onError, powerPreference }) {
    const errorHandler = onError || ((err) => console.error(err));

    if (!canvas) {
        errorHandler(new Error('No canvas element provided.'));
        return null;
    }

    const preference = normalizePowerPreference(powerPreference);
    let gpuContext;
    try {
        gpuContext = await initWebGPU(canvas, { powerPreference: preference });
    } catch (e) {
        errorHandler(e);
        return null;
    }

    const { device, context, format, adapterInfo } = gpuContext;
    const adapterLabel = formatAdapterLabel(adapterInfo);
    const camera = new Camera(canvas, [0, 0, 5]);
    const scene  = createWebGPUScene(device, context, format, canvas, camera);
    let rayState = null;
    let rayTracingError = null;
    let hybridError = null;
    let destroyed = false;

    // Load default cube geometry
    const cubeData = generateCubeData();
    scene.loadGeometry(buildDrawableFromData(device, cubeData));

    function setShaders(wgslSource) {
        if (!wgslSource) return false;
        try {
            const pipeline = createRenderPipeline(device, wgslSource, format);
            scene.updatePipeline(pipeline);
            return true;
        } catch (e) {
            errorHandler(e);
            return false;
        }
    }

    function setScriptSource(source) {
        if (!source) return false;
        try {
            scene.updateUserScript(compileUserScript(source, { camera }));
            return true;
        } catch (e) {
            errorHandler(e);
            return false;
        }
    }

    /**
     * Parses a 3DGS .ply ArrayBuffer and loads it as a splat drawable.
     *
     * View-dependent colour uses whatever SH degree the file provides, capped to
     * what fits the device's storage-binding limit — degree 3 costs 180 B/splat,
     * so very large scenes degrade to a lower degree instead of failing to load.
     *
     * @param {ArrayBuffer} arrayBuffer
     * @returns {{ kind: 'splat', storageBuffer: GPUBuffer, shBuffer: GPUBuffer,
     *            shDegree: number, count: number, bounds: object|null }}
     */
    // Off-main-thread parse/mirror/pack. The shared client (the same one scene-ops
    // uses for mesh PLY) owns a Worker, with a synchronous fallback, and keeps no
    // copy of the cloud afterwards. Lazily imported so the `import.meta`-bearing
    // worker module never enters Jest's babel graph (cf. geometry.js's `new Function` dodge).
    // The shared client outlives this engine: destroy() does not terminate it.
    function getSplatLoader() {
        return import('./splat-loader-client.js').then((mod) => mod.getSharedSplatLoader());
    }

    // The splat cloud currently loaded: its drawable and the Y-flip it was built
    // with. A flip re-reads the drawable's GPU buffers, so no CPU copy is kept.
    let splat = null;
    // Bumped by every load: a flip that started before a load is stale.
    let splatEpoch = 0;
    // Bumped by every flip request: only the latest request may apply.
    let splatFlipSeq = 0;

    // Build the GPU-side splat drawable from a packed payload. GPU buffer
    // creation must stay on the main thread (no device inside the worker), and
    // the SH degree can only be fitted here since it depends on device limits.
    // Shared by the load path and the Y-flip so both produce the same drawable.
    function buildSplatDrawable(payload) {
        // Checked before allocating: unlike the SH buffer (which fitShDegree
        // degrades), an oversized splat buffer used to reach createBuffer and fail
        // as a bare WebGPU validation error with nothing actionable in it.
        //
        // Both limits bind. A storage buffer must fit maxStorageBufferBindingSize
        // *and* maxBufferSize, and their defaults differ (128 MiB vs 256 MiB), so
        // checking only the binding size lets an allocation past this guard fail
        // later on the other one.
        const maxBinding = device.limits.maxStorageBufferBindingSize;
        const maxBuffer = device.limits.maxBufferSize;
        const maxSplatBytes = Math.min(maxBinding, maxBuffer);
        if (payload.packed.byteLength > maxSplatBytes) {
            const mib = (bytes) => Math.round(bytes / 1048576);
            throw new Error(
                `Splat cloud too large for this device: ${payload.count.toLocaleString()} splats ` +
                `need ${mib(payload.packed.byteLength)} MiB, but this device allows ` +
                `${mib(maxSplatBytes)} MiB (maxStorageBufferBindingSize ${mib(maxBinding)} MiB, ` +
                `maxBufferSize ${mib(maxBuffer)} MiB). Load a smaller capture.`,
            );
        }
        const storageBuffer = createSplatStorageBuffer(device, payload.packed);

        const shDegree = fitShDegree(
            payload.shDegree,
            payload.count,
            device.limits.maxStorageBufferBindingSize,
        );
        if (shDegree < payload.shDegree) {
            console.warn(
                `Splat SH degree reduced ${payload.shDegree} -> ${shDegree} to fit ` +
                `maxStorageBufferBindingSize (${device.limits.maxStorageBufferBindingSize} bytes).`,
            );
        }
        const shBuffer = createShStorageBuffer(
            device,
            packShCoeffs(payload.shCoeffs, payload.count, payload.shDegree, shDegree),
        );

        const drawable = {
            kind: 'splat',
            storageBuffer,
            shBuffer,
            shDegree,
            count: payload.count,
            bounds: payload.bounds,
            // Cloud is normalized to origin/radius-1 at load; this maps back to
            // the capture's original world frame (see normalizeInPlace).
            sourceTransform: payload.sourceTransform ?? null,
            // Culled reduction reads this grid, not the centers, so the positions
            // array is not retained.
            cullGrid: payload.cullGrid ?? buildCullGrid(payload.positions, payload.count),
            _debug: { name: 'splat cloud' },
        };
        return drawable;
    }

    /** Builds the splat drawable and makes it the raster drawable (releasing the previous one). */
    function installSplatDrawable(payload, flipY) {
        const drawable = buildSplatDrawable(payload);
        scene.loadGeometry(drawable);
        splat = { drawable, flipY };
        return drawable;
    }

    /**
     * Parses and loads a 3DGS `.ply` or `.spz` (parsing runs in a Web Worker).
     * @param {ArrayBuffer} arrayBuffer
     * @param {{ flipY?: boolean }} [opts] flipY reflects the scene about the XZ
     *        plane (default true — most captures are stored y-down).
     * @returns {Promise<object|null>} the loaded splat drawable, or null when a
     *        newer load started before this one finished or the engine was destroyed meanwhile.
     */
    async function loadSplats(arrayBuffer, { flipY = true } = {}) {
        if (destroyed) throw new Error('WebGPU engine has been destroyed.');
        const epoch = ++splatEpoch;
        const loader = await getSplatLoader();
        const payload = await loader.load(arrayBuffer, flipY);
        // destroy() bumps splatEpoch, so a load still in flight at teardown is dropped here.
        if (epoch !== splatEpoch) return null;
        return installSplatDrawable(payload, flipY);
    }

    /**
     * Copies GPU buffers into CPU-side arrays in one submit. Used by the Y-flip to
     * recover the packed cloud from the drawable instead of a retained copy.
     * @param {GPUBuffer[]} buffers
     * @returns {Promise<ArrayBuffer[]>} one copy per buffer, in order.
     */
    async function readBackBuffers(buffers) {
        const staging = buffers.map((buffer) => device.createBuffer({
            size: buffer.size,
            usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        }));
        const encoder = device.createCommandEncoder();
        buffers.forEach((buffer, i) => encoder.copyBufferToBuffer(buffer, 0, staging[i], 0, buffer.size));
        device.queue.submit([encoder.finish()]);
        try {
            await Promise.all(staging.map((buffer) => buffer.mapAsync(GPUMapMode.READ)));
            return staging.map((buffer) => buffer.getMappedRange().slice(0));
        } finally {
            staging.forEach((buffer) => { buffer.unmap(); buffer.destroy(); });
        }
    }

    /**
     * Toggles the Y-flip on the loaded splat cloud. The packed and SH buffers are
     * read back from the drawable, mirrored, and rebuilt into a new drawable.
     * @returns {Promise<object|null>} the new drawable, or null when nothing changed
     *          or a newer load/flip superseded this one while the readback was pending.
     */
    async function setSplatFlipY(flipY) {
        const want = !!flipY;
        // Any flip request supersedes earlier pending ones, including a no-op request.
        const seq = ++splatFlipSeq;
        const epoch = splatEpoch;
        const current = splat;
        if (!current || scene.getRasterDrawable() !== current.drawable) return null;
        if (want === current.flipY) return null;

        const { drawable } = current;
        const isStale = () => seq !== splatFlipSeq
            || epoch !== splatEpoch
            || scene.getRasterDrawable() !== drawable;
        let packedBytes;
        let shBytes;
        try {
            [packedBytes, shBytes] = await readBackBuffers([drawable.storageBuffer, drawable.shBuffer]);
        } catch (error) {
            if (isStale()) return null; // e.g. the device was destroyed mid-readback
            throw error;
        }
        if (isStale()) return null;

        // The SH buffer holds the fitted degree (drawable.shDegree), not the source degree.
        const { count, shDegree } = drawable;
        const packed = new Float32Array(packedBytes);
        mirrorPackedSplatsY(packed, count);
        const shCoeffs = shDegree > 0 ? new Float32Array(shBytes) : null;
        if (shCoeffs) mirrorShCoeffsY(shCoeffs, count, shDegree);
        return installSplatDrawable({
            packed,
            positions: packedSplatCenters(packed, count),
            shCoeffs,
            shDegree,
            count,
            // Mirroring about the origin-centered cloud leaves bounds and the
            // source transform unchanged, as the worker's flip did.
            bounds: drawable.bounds,
            sourceTransform: drawable.sourceTransform,
        }, want);
    }

    /**
     * Loads a parsed triangle mesh (see mesh-ply-loader.js) as a textured drawable.
     * @param {{ meshData: object, textureBitmap?: ImageBitmap|null }} args
     */
    function loadMesh({ meshData, textureBitmap = null }) {
        const texture = textureBitmap ? createTextureFromImageBitmap(device, textureBitmap) : null;
        const drawable = buildDrawableFromData(device, meshData, texture, meshData.name || 'mesh');
        drawable.bounds = meshData.bounds;
        scene.loadGeometry(drawable);
        return drawable;
    }

    function setSplatDebugMode(mode) {
        scene.setSplatDebugMode(mode);
    }

    /**
     * Approximate relighting of splats: `{ enabled, light: {type, direction|position,
     * color, intensity}, ambient, amount }`, merged over the defaults.
     */
    function setSplatRelight(state) {
        scene.setSplatRelight(mergeSplatRelight(DEFAULT_SPLAT_RELIGHT, state ?? {}));
    }

    /** Clamp the SH degree used for splat shading (0 = flat DC colour). */
    function setSplatShDegree(degree) {
        scene.setSplatShDegree(degree);
    }

    /** Set the splat render mode: 'instanced' or 'tile'. */
    function setSplatRenderMode(mode) {
        scene.setSplatRenderMode(mode);
    }

    /** Set the ordering reduction axis: 'none' or 'culled'. */
    function setSplatReduction(mode) {
        scene.setSplatReduction(mode);
    }

    /** Loads or revision-updates a backend-neutral prepared RayScene. */
    function loadRayScene(sourceScene, { revisions: requestedRevisions } = {}) {
        if (destroyed) throw new Error('WebGPU engine has been destroyed.');
        const preparedScene = isPreparedRayScene(sourceScene) ? sourceScene : prepareRayScene(sourceScene);
        const revisions = normalizeRayRevisions(requestedRevisions, rayState?.revisions);
        const acceleration = rayState
            ? updateAccelerationStructures(rayState.acceleration, preparedScene, revisions)
            : buildAccelerationStructures(preparedScene, { revisions });

        const canReuseStaticPacking = rayState
            && revisions.geometryRevision === rayState.revisions.geometryRevision
            && revisions.materialRevision === rayState.revisions.materialRevision
            && preparedScene.geometries.length === rayState.preparedScene.geometries.length
            && preparedScene.materials.length === rayState.preparedScene.materials.length
            && preparedScene.geometries.every((geometry, index) => geometry === rayState.preparedScene.geometries[index])
            && preparedScene.materials.every((material, index) => material === rayState.preparedScene.materials[index])
            && acceleration.blases.every((blas, index) => blas === rayState.acceleration.blases[index]);
        const revisionsChanged = rayState
            && RAY_REVISION_FIELDS.some((field) => revisions[field] !== rayState.revisions[field]);

        if (canReuseStaticPacking && !revisionsChanged) return rayState.drawable;

        if (canReuseStaticPacking && revisions.instanceRevision !== rayState.revisions.instanceRevision) {
            try {
                const ranges = repackGpuTlasAndInstances(rayState.packedScene, preparedScene, acceleration);
                Object.assign(rayState.drawable, { scene: preparedScene, acceleration, revisions });
                scene.updateRayTlasAndInstances(rayState.drawable, rayState.packedScene, ranges);
                rayState = { ...rayState, preparedScene, acceleration, revisions };
                cameraPoseFromRayScene(camera, preparedScene.camera);
                return rayState.drawable;
            } catch (error) {
                if (!/requires stable instance, node, and leaf counts/.test(error.message)) throw error;
                // Instance add/remove shifts packed BLAS offsets; fall through to full replacement.
            }
        }

        if (canReuseStaticPacking) {
            Object.assign(rayState.drawable, { scene: preparedScene, acceleration, revisions });
            rayState = { ...rayState, preparedScene, acceleration, revisions };
            scene.resetRayAccumulation();
            cameraPoseFromRayScene(camera, preparedScene.camera);
            return rayState.drawable;
        }

        const packedScene = packGpuScene(preparedScene, acceleration);
        const drawable = {
            kind: 'raytrace',
            scene: preparedScene,
            acceleration,
            revisions,
            packedScene,
            bounds: preparedScene.bounds,
            _debug: { name: 'ray scene' },
        };
        rayState = { preparedScene, acceleration, revisions, packedScene, drawable };
        scene.loadRayGeometry(drawable);
        cameraPoseFromRayScene(camera, preparedScene.camera);
        return drawable;
    }

    function loadCornellBox(options) {
        return loadRayScene(createCornellBoxScene(), options);
    }

    async function setRenderMode(mode) {
        scene.setRenderMode(mode);
        return mode;
    }

    function setRayTracingSettings(partial) {
        scene.setRayTracingSettings(partial);
    }

    function setLight(light) {
        scene.setHybridLight(light);
    }

    if (!shaderSources?.wgsl) {
        errorHandler(new Error('Missing WGSL shader source.'));
        return null;
    }

    setShaders(shaderSources.wgsl);
    if (shaderSources.splatWgsl && shaderSources.splatSortWgsl) {
        scene.setSplatShaders(
            withSplatSh(shaderSources.splatWgsl, shaderSources.splatShWgsl, shaderSources.splatRelightWgsl),
            shaderSources.splatSortWgsl,
            shaderSources.splatCullWgsl,
            shaderSources.splatRadixWgsl,
        );
    }
    // Every fullscreen pass (tile blit, post effects) shares one vertex stage.
    const withFullscreen = (wgsl) => {
        if (!wgsl) return wgsl;
        if (!shaderSources.fullscreenTriangleWgsl) {
            errorHandler(new Error('fullscreen-triangle.wgsl source is required for fullscreen passes.'));
            return null;
        }
        return composeWgsl(wgsl, shaderSources.fullscreenTriangleWgsl);
    };
    const blitWgsl = withFullscreen(shaderSources.blitWgsl);
    if (blitWgsl && shaderSources.tileRenderWgsl) {
        scene.setTileShaders(
            blitWgsl,
            withSplatSh(shaderSources.tileRenderWgsl, shaderSources.splatShWgsl, shaderSources.splatRelightWgsl),
            shaderSources.splatRadixWgsl,
        );
    }
    if (shaderSources.raytraceWgsl) {
        try {
            scene.setRayTracingShader(shaderSources.raytraceWgsl);
        } catch (error) {
            rayTracingError = error;
            errorHandler(error);
        }
    }
    if (shaderSources.hybridGbufferWgsl && shaderSources.hybridCompositeWgsl) {
        try {
            scene.setHybridShaders(shaderSources.hybridGbufferWgsl, shaderSources.hybridCompositeWgsl);
        } catch (error) {
            hybridError = error;
            errorHandler(error);
        }
    }
    if (shaderSources.hybridShadowWgsl && !hybridError) {
        try {
            scene.setHybridShadowShader(shaderSources.hybridShadowWgsl);
        } catch (error) {
            hybridError = error;
            errorHandler(error);
        }
    }
    scene.setPostEffectSources({
        postBlurWgsl: withFullscreen(shaderSources.postBlurWgsl),
        postDofWgsl: withFullscreen(shaderSources.postDofWgsl),
    }, errorHandler);
    setScriptSource(scriptSource);
    scene.start();

    return {
        device, scene, camera,
        adapterInfo, adapterLabel, powerPreference: preference,
        setShaders, setScriptSource,
        loadSplats, setSplatFlipY, loadMesh, setSplatDebugMode, setSplatShDegree, setSplatRelight, setSplatRenderMode, setSplatReduction,
        loadRayScene, loadCornellBox, setRenderMode, setRayTracingSettings, setLight,
        /** Sets the post-processing stack: [{ id, enabled, params: { name: value } }] in run order. */
        setPostEffects: (stack) => scene.setPostEffects(stack),
        /** Available effects: [{ id, label, params, passes, requiresDepth }]. */
        getPostEffectCatalog: () => scene.getPostEffectCatalog(),
        resetAccumulation: () => scene.resetRayAccumulation(),
        getRenderMode: () => scene.getRenderMode(),
        getCapabilities: () => ({
            raster: { available: true },
            'raytrace-gpu': {
                available: !!shaderSources.raytraceWgsl && !rayTracingError,
                reason: rayTracingError?.message || (!shaderSources.raytraceWgsl ? 'GPU ray tracing shader is unavailable.' : undefined),
            },
            'hybrid-shadows': {
                available: !!shaderSources.hybridGbufferWgsl
                    && !!shaderSources.hybridCompositeWgsl
                    && !!shaderSources.hybridShadowWgsl
                    && !hybridError,
                reason: hybridError?.message || (
                    !shaderSources.hybridGbufferWgsl
                    || !shaderSources.hybridCompositeWgsl
                    || !shaderSources.hybridShadowWgsl
                        ? 'Hybrid shadow shaders are unavailable.'
                        : undefined
                ),
            },
        }),
        readRayAccumulation: () => scene.readRayAccumulation(),
        readRayDiagnostics: () => scene.readRayDiagnostics(),
        // Benchmark hook: true end-to-end GPU frame cost, for when fps and
        // timestamp spans can't be trusted (see webgpu-scene.measureFrameCost).
        measureFrameCost: (opts) => scene.measureFrameCost(opts),
        getStats: () => ({ ...(scene.getStats() ?? {}), adapter: adapterLabel }),
        destroy: () => {
            if (destroyed) return;
            destroyed = true;
            // Invalidates in-flight splat loads and flips. The shared loader client is
            // not destroyed: it also serves scene-ops and later engines.
            splatEpoch++;
            splatFlipSeq++;
            scene.destroy();
            camera.destroy();
            rayState = null;
            // Last: the device owns the buffers and textures released above. Nothing
            // else shares it, since initWebGPU requests a fresh device per engine.
            device.destroy();
        },
    };
}
