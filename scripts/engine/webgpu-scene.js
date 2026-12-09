/**
 * @file WebGPU scene core — owns shared per-frame state and the render loop,
 *       and dispatches to a Renderer based on the active drawable's `kind`.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 *
 * Shared entities (device/context/camera, view + projection matrices, the
 * user-script tick, resize, and the RAF loop) live here once. Everything that
 * differs per drawable kind lives in a Renderer (see ./renderers/). Adding a
 * new drawable kind is a new Renderer subclass plus a registry entry — the
 * core does not change.
 */
import { createIdentityMatrix, createPerspectiveMatrix } from './matrix.js';
import { MeshRenderer } from './renderers/mesh-renderer.js';
import { SplatRenderer } from './renderers/splat-renderer.js';
import { SplatTileRenderer } from './renderers/splat-tile-renderer.js';
import { RayTraceRenderer } from './renderers/raytrace-renderer.js';
import { HybridShadowRenderer } from './renderers/hybrid-shadow-renderer.js';
import { createRenderTargetTexture } from './webgpu-helpers.js';
import { GpuTimer } from './gpu-timer.js';
import { PostChain } from './post/post-chain.js';
import { buildEffectCatalog, describeCatalog } from './post/effect-catalog.js';

const IDENTITY_MATRIX = createIdentityMatrix();

export function createWebGPUScene(device, context, format, canvas, camera) {
    let rasterDrawable = null;
    let rayDrawable = null;
    let renderMode = 'raster';
    let active = true; // Set to false permanently by destroy().
    let destroyed = false;
    let paused = false;
    // Timestamp of the last rendered frame; null until one has rendered since
    // start/resume/mode switch, so the first delta is 0 rather than page-load time.
    let then = null;
    let fpsAccum = 0, fpsCount = 0, displayFps = 0, displayMs = 0;
    let rafPending = false; // Guard against rAF loop accumulation
    // Matrices of the last rendered frame, for screen-space overlays (getViewState).
    let viewState = null;
    let viewFrame = 0;

    // Real frame-time measurement (CPU) + per-pass GPU timing (timestamp queries).
    let lastFrameTime = 0;
    // The tile renderer times five passes (preprocess, bin, radix, ranges, composite).
    const gpuTimer = new GpuTimer(device, 6);

    let userScript = { init: () => {}, update: () => {} };
    const sceneState = { modelRotation: 0.0, modelViewMatrix: null };

    // Renderer registry — one per drawable kind.
    const meshRenderer = new MeshRenderer(device, format);
    const splatRenderer = new SplatRenderer(device, format);
    const splatTileRenderer = new SplatTileRenderer(device, format);
    const rayTraceRenderer = new RayTraceRenderer(device, format);
    const hybridShadowRenderer = new HybridShadowRenderer(device, format);
    // Post-processing (raster mode only): scene renders into `postColor`, then
    // the chain writes the swapchain. Absent/inactive => the original direct path.
    const postChain = new PostChain(device, format);
    let postCatalog = [];
    let postColor = null;
    let postColorView = null; // created once with postColor, not per frame
    let postColorSize = [0, 0];
    // Per-scene model matrix handed to the user script (reset in place each frame).
    const modelMatrix = createIdentityMatrix();
    // Perspective matrix, rebuilt only when its inputs change (see cachedProjection).
    let projectionCache = null;
    let rayShaderReady = false;
    let hybridShadersReady = false;
    let hybridShadowReady = false;
    let activeSplatRenderer = splatRenderer; // Toggle between instanced and tile modes
    const renderers = new Map([
        ['mesh', meshRenderer],
        ['splat', null], // Resolved via activeSplatRenderer
    ]);

    function rendererFor(target, requestedMode = renderMode) {
        if (!target) return null;
        if (requestedMode === 'raytrace-gpu') return target.kind === 'raytrace' ? rayTraceRenderer : null;
        if (requestedMode === 'hybrid-shadows') return target.kind === 'mesh' ? hybridShadowRenderer : null;
        const kind = target.kind ?? 'mesh';
        if (kind === 'splat') return activeSplatRenderer;
        return renderers.get(kind) ?? null;
    }

    function getDrawable() {
        return renderMode === 'raytrace-gpu' ? rayDrawable : rasterDrawable;
    }

    /**
     * Frees a raster drawable through every renderer that may hold state for it,
     * not just the active one. Splats go through both splat renderers: the
     * instanced one owns the drawable's storage/SH buffers and its sort buffers,
     * so releasing only the active renderer (Tile) used to leak all of them.
     */
    function releaseRasterDrawable(drawable) {
        const kind = drawable.kind ?? 'mesh';
        if (kind === 'splat') {
            splatTileRenderer.releaseDrawable(drawable);
            splatRenderer.releaseDrawable(drawable);
            return;
        }
        rendererFor(drawable, 'raster')?.releaseDrawable(drawable);
        if (kind === 'mesh') hybridShadowRenderer.releaseDrawable(drawable);
    }

    function setRasterDrawable(next) {
        if (next === rasterDrawable) return;
        const previous = rasterDrawable;
        rasterDrawable = next;
        if (previous) releaseRasterDrawable(previous);
        if (renderMode !== 'raytrace-gpu') rendererFor(rasterDrawable, renderMode)?.prepare(rasterDrawable);
        forceUpdate({ reinitScript: true });
    }

    function setRayDrawable(next) {
        if (next === rayDrawable) return;
        const previous = rayDrawable;
        rayDrawable = next;
        if (previous) rayTraceRenderer.releaseDrawable(previous);
        if (renderMode === 'raytrace-gpu') rayTraceRenderer.prepare(rayDrawable);
        forceUpdate();
    }

    function unsupportedMode(message) {
        const error = new Error(message);
        error.code = 'UNSUPPORTED_RENDER_MODE';
        return error;
    }

    function resizeCanvas() {
        const displayWidth = canvas.clientWidth;
        const displayHeight = canvas.clientHeight;
        if (canvas.width !== displayWidth || canvas.height !== displayHeight) {
            canvas.width = displayWidth;
            canvas.height = displayHeight;
            context.configure({
                device,
                format,
                alphaMode: 'premultiplied',
            });
        }
    }

    function ensurePostColor(width, height) {
        if (postColor && postColorSize[0] === width && postColorSize[1] === height) return;
        postColor?.destroy();
        postColor = createRenderTargetTexture(device, width, height, format);
        postColorView = postColor.createView();
        postColorSize = [width, height];
    }

    function releasePostColor() {
        postColor?.destroy();
        postColor = null;
        postColorView = null;
        postColorSize = [0, 0];
    }

    function cachedProjection(fieldOfView, aspect, zNear, zFar) {
        const c = projectionCache;
        if (c && c.fieldOfView === fieldOfView && c.aspect === aspect && c.zNear === zNear && c.zFar === zFar) {
            return c.matrix;
        }
        const matrix = createPerspectiveMatrix(fieldOfView, aspect, zNear, zFar);
        projectionCache = { fieldOfView, aspect, zNear, zFar, matrix };
        return matrix;
    }

    function forceUpdate({ reinitScript = false } = {}) {
        if (!active || paused) return;
        if (reinitScript) {
            try { userScript.init(sceneState); } catch (e) { /* ignore */ }
        }
        if (!rafPending) {
            rafPending = true;
            requestAnimationFrame(render);
        }
    }

    function render(now) {
        // Cleared before the active check: this callback has fired, so nothing is
        // scheduled any more either way. Returning early while still holding the
        // flag would strand it true, and a suspended loop (measureFrameCost) would
        // then never re-arm — rendering stops permanently after a benchmark.
        rafPending = false;
        if (!active || paused) return;
        try {
            _renderFrame(now);
        } catch (e) {
            console.error('WebGPU render error:', e);
        }
        if (active && !paused) {
            rafPending = true;
            requestAnimationFrame(render);
        }
    }

    function _renderFrame(now) {
        const frameStartTime = performance.now();
        gpuTimer.beginFrame();
        now *= 0.001;
        // First frame since start/resume/mode switch: report 0, not the time since
        // page load. The FPS block below skips non-positive deltas, so no sample either.
        const deltaTime = then === null ? 0 : now - then;
        then = now;

        // Rolling FPS (update display every ~500ms).
        if (deltaTime > 0) {
            fpsAccum += 1 / deltaTime;
            fpsCount++;
            if (fpsCount >= 30) {
                displayFps = Math.round(fpsAccum / fpsCount);
                fpsAccum = 0;
                fpsCount = 0;
            }
        }

        const current = getDrawable();
        const renderer = rendererFor(current);
        if (!renderer || !current) {
            return;
        }

        resizeCanvas();
        const width = canvas.width;
        const height = canvas.height;
        if (width === 0 || height === 0) {
            return;
        }

        // --- Shared per-frame state (computed once for every renderer) ---
        const fieldOfView = 45 * Math.PI / 180;
        const aspect = width / height;
        // Fit near/far to the scene's scale so large scanned meshes (coords in the
        // hundreds) aren't clipped by a fixed 100-unit far plane; small scenes
        // (cube/sphere/splat, ~unit-scale) keep the original 0.1 / 100 range.
        const boundsRadius = current?.bounds?.radius ?? 0;
        const zFar = Math.max(100, (camera.zoom + boundsRadius) * 2 + 10);
        const zNear = Math.max(0.1, zFar / 1000);
        const projectionMatrix = cachedProjection(fieldOfView, aspect, zNear, zFar);

        // Kept per frame: user scripts get `camera` and may write its target/zoom/
        // rotation directly, without calling updateViewMatrix() themselves.
        camera.updateViewMatrix();
        const viewMatrix = camera.getViewMatrix();
        viewState = {
            frame: ++viewFrame,
            viewMatrix,
            projectionMatrix,
            width,
            height,
            bounds: current.bounds ?? null,
        };

        // The user script mutates sceneState.modelViewMatrix as the model matrix. The
        // matrix is reset to identity in place; renderers copy it out during record().
        modelMatrix.set(IDENTITY_MATRIX);
        sceneState.modelViewMatrix = modelMatrix;
        if (renderMode === 'raster' || renderMode === 'hybrid-shadows') {
            try { userScript.update(sceneState, deltaTime); } catch (e) { /* ignore */ }
        }

        const encoder = device.createCommandEncoder();
        const targetView = context.getCurrentTexture().createView();
        // Only splat/mesh raster output goes through post; ray modes own their
        // own accumulation and compositing.
        const usePost = renderMode === 'raster'
            && postChain.isActive({ hasDepth: renderer === meshRenderer });
        if (usePost) ensurePostColor(width, height);
        else if (postColor) releasePostColor();
        const frame = {
            device,
            encoder,
            targetView: usePost ? postColorView : targetView,
            camera,
            viewMatrix,
            projectionMatrix,
            width,
            height,
            deltaTime,
            sceneState,
            gpuTimer,
        };

        renderer.record(frame, current);

        if (usePost) {
            // Depth is read after record(), which may have (re)allocated it. Splat
            // renderers write none, so DoF is skipped for them.
            postChain.record(encoder, {
                sourceView: frame.targetView,
                depthView: renderer === meshRenderer ? meshRenderer.getDepthView() : null,
                targetView,
                width,
                height,
                near: zNear,
                far: zFar,
                gpuTimer,
            });
        }

        gpuTimer.resolve(encoder);
        device.queue.submit([encoder.finish()]);
        gpuTimer.readback(); // async; not awaited (single-flight)
        renderer.afterSubmit?.();

        // Measure actual frame time.
        const frameEndTime = performance.now();
        lastFrameTime = frameEndTime - frameStartTime;
        displayMs = Math.round(lastFrameTime * 100) / 100;
    }

    return {
        start() {
            meshRenderer.init();
            splatRenderer.init();
            splatTileRenderer.init();
            hybridShadowRenderer.init();
            forceUpdate({ reinitScript: true });
        },

        pause() {
            paused = true;
        },

        resume() {
            if (!active || !paused) return;
            paused = false;
            then = null;
            forceUpdate();
        },

        setSplatRenderMode(mode) {
            const nextRenderer = mode === 'tile' ? splatTileRenderer : splatRenderer;
            if (activeSplatRenderer === nextRenderer) return;
            // Leaving Tile frees its projected/sort buffers. The reverse is not
            // symmetric: SplatRenderer.releaseDrawable destroys the drawable's own
            // buffers, so the instanced renderer's state stays resident.
            if (activeSplatRenderer === splatTileRenderer) splatTileRenderer.releaseDrawable(rasterDrawable);
            activeSplatRenderer = nextRenderer;
            if (rasterDrawable?.kind === 'splat') {
                activeSplatRenderer.prepare(rasterDrawable);
            }
            forceUpdate();
        },

        updatePipeline(newPipeline) {
            meshRenderer.setPipeline(newPipeline);
            if (renderMode === 'raster') rendererFor(rasterDrawable, 'raster')?.prepare(rasterDrawable);
            forceUpdate();
        },

        updateUserScript(newScript) {
            userScript = newScript;
            forceUpdate({ reinitScript: false });
        },

        setSplatShaders(splatWgsl, sortWgsl, cullWgsl, radixWgsl) {
            if (!splatWgsl || !sortWgsl) return;
            splatRenderer.setShaders(splatWgsl, sortWgsl, cullWgsl, radixWgsl);
            if (rasterDrawable?.kind === 'splat') splatRenderer.prepare(rasterDrawable);
            forceUpdate();
        },

        setSplatReduction(mode) {
            splatRenderer.setReduction(mode);
            if (rasterDrawable?.kind === 'splat') splatRenderer.prepare(rasterDrawable);
            forceUpdate();
        },

        setTileShaders(blitWgsl, tileRenderWgsl, radixWgsl) {
            if (!blitWgsl || !tileRenderWgsl) return;
            splatTileRenderer.setShaders(blitWgsl, tileRenderWgsl, radixWgsl);
            if (rasterDrawable?.kind === 'splat' && activeSplatRenderer === splatTileRenderer) {
                splatTileRenderer.prepare(rasterDrawable);
            }
            forceUpdate();
        },

        setSplatDebugMode(mode) {
            // Each renderer keeps only the modes it implements and ignores the rest.
            splatRenderer.setDebugMode(mode);
            splatTileRenderer.setDebugMode(mode);
            forceUpdate();
        },

        setSplatShDegree(degree) {
            splatRenderer.setMaxShDegree(degree);
            splatTileRenderer.setMaxShDegree(degree);
            forceUpdate();
        },

        setSplatRelight(state) {
            splatRenderer.setRelight(state);
            splatTileRenderer.setRelight(state);
            forceUpdate();
        },

        setRayTracingShader(wgslSource) {
            if (!wgslSource) return false;
            rayTraceRenderer.setShader(wgslSource);
            rayShaderReady = true;
            if (renderMode === 'raytrace-gpu' && rayDrawable) rayTraceRenderer.prepare(rayDrawable);
            forceUpdate();
            return true;
        },

        setHybridShaders(gbufferSource, compositeSource) {
            if (!gbufferSource || !compositeSource) return false;
            hybridShadowRenderer.setShaders(gbufferSource, compositeSource);
            hybridShadersReady = true;
            if (renderMode === 'hybrid-shadows' && rasterDrawable) hybridShadowRenderer.prepare(rasterDrawable);
            forceUpdate();
            return true;
        },

        setHybridShadowShader(shadowSource) {
            if (!shadowSource) return false;
            hybridShadowRenderer.setShadowShader(shadowSource);
            hybridShadowReady = true;
            if (renderMode === 'hybrid-shadows' && rasterDrawable) hybridShadowRenderer.prepare(rasterDrawable);
            forceUpdate();
            return true;
        },

        setHybridLight(light) {
            hybridShadowRenderer.setLight(light);
            forceUpdate();
        },

        /** Installs the effect shaders (id -> WGSL) parsed into the catalog. */
        setPostEffectSources(shaderSources, onError) {
            postCatalog = buildEffectCatalog(shaderSources, onError);
            postChain.setCatalog(postCatalog);
            forceUpdate();
        },

        /** @param {Array<{id:string,enabled:boolean,params?:Object}>} stack in execution order */
        setPostEffects(stack) {
            postChain.setStack(stack);
            forceUpdate();
        },

        getPostEffectCatalog: () => describeCatalog(postCatalog),

        setRenderMode(nextMode) {
            if (nextMode !== 'raster' && nextMode !== 'raytrace-gpu' && nextMode !== 'hybrid-shadows') {
                throw unsupportedMode(`Unsupported WebGPU render mode: ${nextMode}`);
            }
            if (nextMode === renderMode) return;
            if (nextMode === 'raytrace-gpu') {
                if (!rayShaderReady) throw unsupportedMode('GPU ray tracing shader is unavailable.');
                if (!rayDrawable) throw unsupportedMode('No ray-traceable scene is loaded.');
                rayTraceRenderer.prepare(rayDrawable);
            } else if (nextMode === 'hybrid-shadows') {
                if (!hybridShadersReady) throw unsupportedMode('Hybrid shadow shaders are unavailable.');
                if (!hybridShadowReady) throw unsupportedMode('Hybrid any-hit shadow shader is unavailable.');
                if (!rasterDrawable || (rasterDrawable.kind ?? 'mesh') !== 'mesh') {
                    throw unsupportedMode('Hybrid shadows require a triangle mesh drawable.');
                }
                if (!rasterDrawable.rayTracing?.preparedRayScene) {
                    throw unsupportedMode('Hybrid shadows require a ray-traceable mesh sidecar.');
                }
                hybridShadowRenderer.prepare(rasterDrawable);
            } else if (rasterDrawable) {
                rendererFor(rasterDrawable, 'raster')?.prepare(rasterDrawable);
            }
            renderMode = nextMode;
            then = null;
            forceUpdate();
        },

        getRenderMode: () => renderMode,

        /**
         * The view/projection of the last rendered frame plus the drawn
         * drawable's bounds, for overlays that must line up with the image
         * (the light gizmo). `frame` increments per rendered frame; null until
         * the first frame. width/height are canvas pixels (= CSS pixels here).
         */
        getViewState: () => viewState,

        setRayTracingSettings(partial) {
            rayTraceRenderer.setSettings(partial);
            forceUpdate();
        },

        resetRayAccumulation() {
            rayTraceRenderer.resetAccumulation();
            forceUpdate();
        },

        updateRayTlasAndInstances(target, packed, ranges) {
            if (target !== rayDrawable) throw new Error('TLAS update target is not the retained ray drawable.');
            rayTraceRenderer.updateTlasAndInstances(target, packed, ranges);
            forceUpdate();
        },

        readRayAccumulation: () => rayTraceRenderer.readAccumulation(),
        /** Diagnostic: last frame's tile-binning buffers (see SplatTileRenderer.readDebugState). */
        readTileDebugState: () => splatTileRenderer.readDebugState(),
        readRayDiagnostics: () => rayTraceRenderer.readDiagnostics(),

        /**
         * Measures end-to-end GPU cost per frame by rendering frames back to back
         * and awaiting `queue.onSubmittedWorkDone()` after each.
         *
         * This exists because neither existing signal is trustworthy at scale:
         * `fps` is the rAF callback rate (the GPU queues behind it, so it reads
         * ~60 while frames take a second), `frameMs` is CPU encode time only, and
         * timestamp readbacks stop landing entirely on very heavy scenes — a
         * 3.5M-splat cloud yields zero samples. Waiting on submitted work
         * measures the thing itself and degrades gracefully instead.
         *
         * The rAF loop is paused for the duration so measured frames don't
         * interleave with scheduled ones.
         *
         * @param {{frames?: number, warmup?: number}} [opts]
         * @returns {Promise<{frames:number, medianMs:number, meanMs:number, minMs:number, maxMs:number}|null>}
         */
        async measureFrameCost({ frames = 20, warmup = 3 } = {}) {
            if (!getDrawable() || !rendererFor(getDrawable())) return null;
            const wasActive = active;
            active = false; // suspend the rAF loop
            try {
                for (let i = 0; i < warmup; i++) {
                    _renderFrame(performance.now());
                    await device.queue.onSubmittedWorkDone();
                }
                const samples = [];
                for (let i = 0; i < frames; i++) {
                    const t0 = performance.now();
                    _renderFrame(performance.now());
                    await device.queue.onSubmittedWorkDone();
                    samples.push(performance.now() - t0);
                }
                if (samples.length === 0) return null;
                const sorted = [...samples].sort((a, b) => a - b);
                return {
                    frames: sorted.length,
                    medianMs: sorted[Math.floor(sorted.length / 2)],
                    meanMs: sorted.reduce((a, b) => a + b, 0) / sorted.length,
                    minMs: sorted[0],
                    maxMs: sorted[sorted.length - 1],
                };
            } finally {
                active = wasActive;
                if (active && !paused && !rafPending) {
                    rafPending = true;
                    requestAnimationFrame(render);
                }
            }
        },

        loadGeometry(newDrawable) {
            setRasterDrawable(newDrawable);
        },

        loadRayGeometry(newDrawable) {
            setRayDrawable(newDrawable);
        },

        getDrawable,
        getRasterDrawable: () => rasterDrawable,
        getRayDrawable: () => rayDrawable,

        getStats() {
            const drawable = getDrawable();
            if (renderMode === 'raytrace-gpu') {
                return {
                    ...rayTraceRenderer.getStats(),
                    fps: displayFps,
                    frameMs: displayMs,
                    passMs: gpuTimer.getDurations(),
                };
            }
            if (renderMode === 'hybrid-shadows') {
                return {
                    ...hybridShadowRenderer.getStats(),
                    fps: displayFps,
                    frameMs: displayMs,
                    passMs: gpuTimer.getDurations(),
                };
            }
            const isSplat = drawable?.kind === 'splat';
            const info = isSplat ? activeSplatRenderer.getReductionInfo?.() : null;
            const total = isSplat ? drawable.count : 0;
            return {
                backend: 'webgpu',
                renderMode,
                fps: displayFps,
                frameMs: displayMs,
                drawableKind: drawable?.kind ?? 'none',
                triangleCount: drawable?.kind === 'mesh' ? drawable.vertexCount / 3 : 0,
                splatCount: total,
                reductionMode: info?.mode ?? 'none',
                sortMode: info?.sort ?? 'radix',
                // Splats actually drawn after reduction (== total when not culling).
                visibleSplats: (info && info.visible >= 0) ? info.visible : total,
                splatRenderMode: isSplat ? (activeSplatRenderer === splatTileRenderer ? 'tile' : 'instanced') : null,
                tileDensity: isSplat ? (activeSplatRenderer.getDensityStats?.() ?? null) : null,
                tileList: isSplat ? (activeSplatRenderer.getListStats?.() ?? null) : null,
                passMs: gpuTimer.getDurations(), // { sort?, reduce? } in ms, GPU timestamp based
            };
        },

        destroy() {
            if (destroyed) return;
            destroyed = true;
            active = false;
            paused = true;
            if (rasterDrawable) releaseRasterDrawable(rasterDrawable);
            if (rayDrawable) rayTraceRenderer.releaseDrawable(rayDrawable);
            meshRenderer.destroy();
            splatRenderer.destroy();
            splatTileRenderer.destroy();
            rayTraceRenderer.destroy();
            hybridShadowRenderer.destroy();
            gpuTimer.destroy();
            postChain.destroy();
            releasePostColor();
            rasterDrawable = null;
            rayDrawable = null;
        },
    };
}
