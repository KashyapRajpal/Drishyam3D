/**
 * @file SplatRenderer — 3D Gaussian Splatting path for the WebGPU backend.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 *
 * Draws splats as instanced premultiplied-alpha billboards. Depth ordering is
 * delegated to a pluggable SortBackend and the splat set to a ReductionStage
 * (see docs/splat-ordering.md); this renderer owns only the render/debug
 * pipelines, the render-params buffer, and the blend pass. A debug mode draws
 * splat centers as points to validate parsing/projection independently.
 *
 * Shared entities (camera, view/projection matrices) arrive via `frame`.
 */
import { Renderer } from './renderer.js';
import { createUniformBuffer } from '../webgpu-helpers.js';
import { matrixEquals } from '../matrix.js';
import {
    createSplatRenderPipeline,
    createSplatDebugPipeline,
    shCoeffCount,
} from '../splat-helpers.js';
import { RadixSortBackend } from '../ordering/radix-backend.js';
import { NoneReduction } from '../ordering/none-reduction.js';
import { CulledReduction } from '../ordering/culled-reduction.js';
import {
    DEFAULT_SPLAT_RELIGHT, mergeSplatRelight, relightUniform, writeRelightParams,
} from '../splat-relight.js';

// proj(64) + view(64) + viewport(8) + shStride(4) + pad(4) + camPos(12) + shDegree(4)
// + SplatRelight(48). camPos lands at byte 144, 16-byte aligned as WGSL requires
// for vec3; the relight struct follows at byte 160 (RenderParams in splat.wgsl).
export const RENDER_PARAMS_SIZE = 208;
/** Float offset of `relight` in RenderParams (byte 160). */
export const RELIGHT_PARAMS_OFFSET = 40;

export class SplatRenderer extends Renderer {
    get kind() { return 'splat'; }

    constructor(device, format) {
        super(device, format);
        this.renderPipeline = null;
        this.debugPipeline = null;

        this.renderParamsBuffer = null;
        this.renderParamsData = new Float32Array(RENDER_PARAMS_SIZE / 4);
        // Aliased u32 view so shStride/shDegree can share the render-params scratch.
        this.renderParamsU32 = new Uint32Array(this.renderParamsData.buffer);

        this.debugMode = 'off'; // 'off' | 'points' | 'normals'
        this.relight = DEFAULT_SPLAT_RELIGHT;
        // SplatRelight uniform for the current relight + debug state. Rebuilt only by
        // setRelight/setDebugMode, so record() does not allocate per frame.
        this._updateRelightUniform();
        // Upper bound on SH degree, for A/B-ing view-dependent colour in the UI.
        this.maxShDegree = 3;

        // Pluggable ordering (see docs/splat-ordering.md). The depth sort is Radix;
        // the reduction axis swaps between None (passthrough) and Culled via setReduction().
        this.radixSort = new RadixSortBackend(device);
        this.sortBackend = this.radixSort;
        this.noneReduction = new NoneReduction(device);
        this.culledReduction = new CulledReduction(device);
        this.reduction = this.noneReduction;

        this.renderBindGroup = null;
        this.debugBindGroup = null;

        // Inputs of the last completed ordering run and its result (see _orderFor).
        // The matrix copies are Float64 and kept in place, so skipped frames allocate nothing.
        this.orderCache = {
            valid: false,
            drawable: null,
            count: 0,
            sortBackend: null,
            reduction: null,
            view: new Float64Array(16),
            projection: new Float64Array(16),
            result: null,
        };
    }

    init() {
        this.renderParamsBuffer = createUniformBuffer(this.device, RENDER_PARAMS_SIZE);
        this.radixSort.init();
        this.noneReduction.init();
        this.culledReduction.init();
    }

    /** Build the render + debug pipelines; hand the sort + cull WGSL to the backends. */
    setShaders(splatWgsl, sortWgsl, cullWgsl, radixWgsl) {
        this.renderPipeline = createSplatRenderPipeline(this.device, splatWgsl, this.format);
        this.debugPipeline = createSplatDebugPipeline(this.device, splatWgsl, this.format);
        this.radixSort.setShaders(sortWgsl, radixWgsl);
        if (cullWgsl) this.culledReduction.setShaders(cullWgsl);
        this.invalidateOrder();
    }

    /** 'off' | 'points' | 'normals'; anything else is 'off'. */
    setDebugMode(mode) {
        this.debugMode = mode === 'points' || mode === 'normals' ? mode : 'off';
        this._updateRelightUniform();
    }

    /** Relight state (see splat-relight.js); sanitised so bad input cannot reach the GPU. */
    setRelight(state) {
        this.relight = mergeSplatRelight(DEFAULT_SPLAT_RELIGHT, state ?? {});
        this._updateRelightUniform();
    }

    _updateRelightUniform() {
        this.relightU = relightUniform(this.relight, { showNormals: this.debugMode === 'normals' });
    }

    /** Select the reduction axis: 'none' (passthrough) or 'culled' (frustum cull). */
    setReduction(mode) {
        this.reduction = mode === 'culled' ? this.culledReduction : this.noneReduction;
        this.invalidateOrder();
    }

    /** Debug info for the stats overlay: active sort/reduction + visible-splat count. */
    getReductionInfo() {
        return {
            mode: this.reduction.name,
            sort: this.sortBackend.name,
            visible: this.reduction.visibleCount, // -1 ⇒ not culling (all visible)
        };
    }

    /** Clamp the SH degree used for shading (0 = flat DC colour). */
    setMaxShDegree(degree) {
        this.maxShDegree = Math.max(0, Math.min(3, degree | 0));
    }

    prepare(drawable) {
        this.renderBindGroup = null;
        this.debugBindGroup = null;
        // Rebuilt sort/reduction buffers are new, so the last order is void.
        this.invalidateOrder();
        if (!drawable || drawable.kind !== 'splat' || !drawable.count || !drawable.shBuffer) return;
        if (!this.renderPipeline || !this.renderParamsBuffer) return;

        this.reduction.prepare(drawable);
        this.sortBackend.prepare(drawable);
        const indexBuffer = this.sortBackend.indexBuffer;
        if (!indexBuffer) return;

        const { device } = this;
        const { storageBuffer } = drawable;

        this.renderBindGroup = device.createBindGroup({
            layout: this.renderPipeline.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: { buffer: this.renderParamsBuffer } },
                { binding: 1, resource: { buffer: storageBuffer } },
                { binding: 2, resource: { buffer: indexBuffer } },
                { binding: 3, resource: { buffer: drawable.shBuffer } },
            ],
        });
        this.debugBindGroup = device.createBindGroup({
            layout: this.debugPipeline.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: { buffer: this.renderParamsBuffer } },
                { binding: 1, resource: { buffer: storageBuffer } },
            ],
        });
    }

    record(frame, drawable) {
        const { device, encoder, targetView, camera, viewMatrix, projectionMatrix, width, height } = frame;
        if (!this.renderPipeline || !drawable.count) return;

        // Upload render params (proj, view, viewport, camera position, SH stride/degree).
        this.renderParamsData.set(projectionMatrix, 0);
        this.renderParamsData.set(viewMatrix, 16);
        this.renderParamsData[32] = width;
        this.renderParamsData[33] = height;
        // Buffer stride is fixed by the loaded scene; the displayed degree is clamped
        // independently, so lowering it must not shift where each splat's SH starts.
        this.renderParamsU32[34] = shCoeffCount(drawable.shDegree ?? 0);
        const eye = camera?.getPosition?.() ?? [0, 0, 0];
        this.renderParamsData[36] = eye[0];
        this.renderParamsData[37] = eye[1];
        this.renderParamsData[38] = eye[2];
        this.renderParamsU32[39] = Math.min(drawable.shDegree ?? 0, this.maxShDegree);
        writeRelightParams(this.renderParamsData, this.renderParamsU32, RELIGHT_PARAMS_OFFSET, this.relightU);
        device.queue.writeBuffer(this.renderParamsBuffer, 0, this.renderParamsData);

        const colorAttachment = {
            view: targetView,
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
            loadOp: 'clear',
            storeOp: 'store',
        };

        if (this.debugMode === 'points') {
            if (!this.debugBindGroup) return;
            const pass = encoder.beginRenderPass({ colorAttachments: [colorAttachment] });
            pass.setPipeline(this.debugPipeline);
            pass.setBindGroup(0, this.debugBindGroup);
            pass.draw(drawable.count); // one point per splat
            pass.end();
            return;
        }

        if (!this.renderBindGroup) return;

        // Sort back-to-front; the active reduction may mask culled keys mid-sort and
        // return indirect draw args (see docs/splat-ordering.md).
        const sortResult = this._orderFor(frame, drawable);

        // --- Blend pass (instanced billboards, back-to-front) ---
        // Timed as 'render': with no early-out, every splat rasterizes its full
        // quad, so this pass — not the sort — is what dominates large scenes.
        // Measuring it directly beats inferring it by subtracting sort from fps.
        const renderTs = frame.gpuTimer?.span('render');
        const pass = encoder.beginRenderPass({
            colorAttachments: [colorAttachment],
            ...(renderTs ? { timestampWrites: renderTs } : {}),
        });
        pass.setPipeline(this.renderPipeline);
        pass.setBindGroup(0, this.renderBindGroup);
        if (sortResult?.indirect) {
            pass.drawIndirect(sortResult.indirect, 0); // only the visible instance count
        } else {
            pass.draw(4, drawable.count); // 4-vertex strip per splat instance
        }
        pass.end();
    }

    /**
     * The ordering for this frame. The sort and reduction write GPU buffers that
     * persist between frames, so when the inputs match the last completed run the
     * dispatches are skipped and that run's index buffer and indirect args are drawn
     * again. The same inputs yield the same buffers, so the drawn order is unchanged.
     *
     * Inputs: drawable identity and count, active sort backend, active reduction,
     * and the view and projection matrices (culling reads the frustum from both).
     * Anything else that rewrites those buffers goes through prepare() or
     * invalidateOrder().
     */
    _orderFor(frame, drawable) {
        const { viewMatrix, projectionMatrix } = frame;
        const c = this.orderCache;
        if (c.valid && c.drawable === drawable && c.count === drawable.count
            && c.sortBackend === this.sortBackend && c.reduction === this.reduction
            && matrixEquals(c.view, viewMatrix) && matrixEquals(c.projection, projectionMatrix)) {
            return c.result;
        }
        // Marked invalid before run(): if it throws, the next frame must not reuse a partial order.
        c.valid = false;
        const result = this.sortBackend.run(frame, drawable, this.reduction);
        c.drawable = drawable;
        c.count = drawable.count;
        c.sortBackend = this.sortBackend;
        c.reduction = this.reduction;
        // Copies, not references: the live matrices may be reused, and the CPU frustum
        // planes are built from these doubles, so the compare is exact at that precision.
        for (let i = 0; i < 16; i++) {
            c.view[i] = viewMatrix[i];
            c.projection[i] = projectionMatrix[i];
        }
        c.result = result;
        c.valid = true;
        return result;
    }

    /**
     * Force the next frame to re-run the ordering. Call after rewriting the
     * drawable's storage buffer in place (same drawable object, new contents),
     * which the cache inputs cannot observe. Y-flip does not need this: it builds a
     * new drawable object, which fails the drawable check in _orderFor().
     */
    invalidateOrder() {
        const c = this.orderCache;
        c.valid = false;
        c.drawable = null;
        c.sortBackend = null;
        c.reduction = null;
        c.result = null;
    }

    releaseDrawable(drawable) {
        // The storage and SH buffers are owned by the drawable (created by the facade).
        if (drawable?.storageBuffer?.destroy) drawable.storageBuffer.destroy();
        if (drawable?.shBuffer?.destroy) drawable.shBuffer.destroy();
        this.radixSort.releaseDrawable(drawable);
        this.noneReduction.releaseDrawable(drawable);
        this.culledReduction.releaseDrawable(drawable);
        this.renderBindGroup = null;
        this.debugBindGroup = null;
        this.invalidateOrder();
    }

    destroy() {
        this.radixSort.destroy();
        this.noneReduction.destroy();
        this.culledReduction.destroy();
        this.renderParamsBuffer?.destroy?.();
    }
}
