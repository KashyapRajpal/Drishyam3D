/**
 * @file SplatTileRenderer — compute-based tile renderer for 3D Gaussian Splatting.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 *
 * Tile-based splatting (Kerbl et al. 2023), all on the GPU each frame:
 *
 *   preprocess  per splat: project, footprint, SH colour, tiles touched
 *   bin         scan → per-splat write offsets + list total (sized on the GPU)
 *               duplicate → one (tile | depth) key per splat × tile
 *               radix sort (TileKeySort, indirect dispatch) → tiles contiguous,
 *               front-to-back within each
 *               tile ranges → [start, end) of every tile's run
 *   composite   per 16×16 tile: blend only its own run, early exit on saturation
 *   blit        storage texture → swapchain
 *
 * Key math is mirrored and unit-tested in ../tile-binning.js. The shader's
 * footprint reproduces splat.wgsl's so the instanced renderer is the visual
 * oracle (see visual/cases.mjs).
 *
 * The key list grows on demand: the needed length is read back asynchronously
 * (one frame late, single-flight), and the list is reallocated with headroom
 * when it nears capacity. A frame that overflows drops the excess entries and
 * reports it in the stats rather than stalling.
 *
 * The Sort/Reduction axes and point-debug modes do not apply here. Its own debug
 * view is 'tile-density': a heatmap of each tile's list length, also read back
 * for the stats overlay.
 */
import { Renderer } from './renderer.js';
import { createUniformBuffer } from '../webgpu-helpers.js';
import { shCoeffCount } from '../splat-helpers.js';
import {
    DEFAULT_SPLAT_RELIGHT, mergeSplatRelight, relightUniform, writeRelightParams,
} from '../splat-relight.js';
import { TileKeySort, RADIX_PARAMS_STRIDE } from '../ordering/tile-key-sort.js';
import { RADIX_PASSES } from '../ordering/radix-reference.js';
import { summarizeTileCounts } from '../tile-density.js';
import {
    LIST_BLOCK,
    TILE_SIZE,
    grownCapacity,
    initialCapacity,
    tileBitsFor,
} from '../tile-binning.js';

export { TILE_SIZE };
const WORKGROUP = 256;                   // every 1D entry point in splat-tile-render.wgsl
const PROJECTED_STRIDE = 48;             // bytes per Projected record
// proj(64) + view(64) + viewport(8) + shStride + shDegree + camPos(12) + count
// + tilesX + tilesY + debugMode + depthBits + capacity, padded to 16-byte alignment
// (byte 192), then SplatRelight(48) — TileParams in splat-tile-render.wgsl.
export const PARAMS_SIZE = 240;
/** Float offset of `relight` in TileParams (byte 192). */
export const RELIGHT_PARAMS_OFFSET = 48;
const COUNTERS_SIZE = 16;                // [total, needed, overflowed, pad]
const DISPATCH_ARGS_SIZE = 6 * 4;        // [radix blocks x,y,z][tile-range groups x,y,z]
const TILE_RANGE_ARGS_OFFSET = 3 * 4;
const MAX_WORKGROUPS_1D = 65535;

/** Debug modes this renderer implements, and their shader codes. */
export const TILE_DEBUG_MODES = Object.freeze({ off: 0, 'tile-density': 1, normals: 2 });
// Readbacks (density counts, list length) are refreshed at most this often.
const READBACK_INTERVAL_MS = 250;

/** Tile grid covering a width×height framebuffer. */
export function tileGrid(width, height) {
    return {
        tilesX: Math.ceil(width / TILE_SIZE),
        tilesY: Math.ceil(height / TILE_SIZE),
    };
}

/** Single-flight async readback of a small GPU buffer, at most every READBACK_INTERVAL_MS. */
class Readback {
    constructor(device, size) {
        this.buffer = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        this.busy = false;
        this.armed = false;
        this.lastAt = -Infinity;
    }

    /** Records a copy if one is due; returns whether it did. */
    copy(encoder, source) {
        if (this.busy || this.armed) return false;
        const now = performance.now();
        if (now - this.lastAt < READBACK_INTERVAL_MS) return false;
        this.lastAt = now;
        encoder.copyBufferToBuffer(source, 0, this.buffer, 0, this.buffer.size);
        this.armed = true;
        return true;
    }

    /** After submit: map the copied bytes and hand a Uint32Array to `onData`. */
    map(onData) {
        if (!this.armed) return;
        this.armed = false;
        this.busy = true;
        this.buffer.mapAsync(GPUMapMode.READ)
            .then(() => {
                const data = new Uint32Array(this.buffer.getMappedRange().slice(0));
                this.buffer.unmap();
                onData(data);
            })
            .catch(() => { /* destroyed by a resize/release mid-map */ })
            .finally(() => { this.busy = false; });
    }

    destroy() {
        this.buffer.destroy?.();
    }
}

export class SplatTileRenderer extends Renderer {
    get kind() { return 'splat'; }

    constructor(device, format) {
        super(device, format);
        this.blitPipeline = null;
        this.pipelines = null; // splat-tile-render.wgsl entry points

        this.paramsBuffer = null;
        this.paramsData = new Float32Array(PARAMS_SIZE / 4);
        this.paramsU32 = new Uint32Array(this.paramsData.buffer);
        this.maxShDegree = 3;
        this.debugMode = 'off';
        this.relight = DEFAULT_SPLAT_RELIGHT;
        this._updateRelightUniform(); // rebuilt by setRelight/setDebugMode, not per frame

        this.keySort = new TileKeySort(device);
        this.maxBindingBytes = Math.min(
            device.limits?.maxStorageBufferBindingSize ?? 128 * 1024 * 1024,
            device.limits?.maxBufferSize ?? 256 * 1024 * 1024,
        );

        // Per-drawable state.
        this.drawable = null;
        // A drawable whose prepare() failed (e.g. too many splats for 1D dispatch, or no
        // shBuffer yet). record() skips it so the failure is attempted once, not every
        // frame; setShaders() and releaseDrawable() clear it.
        this.failedDrawable = null;
        this.drawableRes = null;   // { projected, offsets, blockSums, counters, radixParams, dispatchArgs }
        this.capacity = 0;
        this.pendingCapacity = 0;  // set by the length readback; applied on the next record()

        // Per-framebuffer-size state.
        this.sizeRes = null;       // { outputTexture, tileCounts, tileRanges, width, height, tilesX, tilesY }
        this.blitBindGroup = null;

        this.bindGroups = null;    // rebuilt whenever any bound resource changes

        this.countersReadback = null;
        this.densityReadback = null;
        this.listStats = null;     // { entries, capacity, overflow }
        this.densityStats = null;
    }

    init() {
        this.paramsBuffer = createUniformBuffer(this.device, PARAMS_SIZE);
    }

    /**
     * @param {string} blitWgsl  fullscreen storage-texture → swapchain
     * @param {string} tileWgsl  splat-tile-render.wgsl with splat-sh.wgsl appended
     * @param {string} radixWgsl splat-radix-sort.wgsl
     */
    setShaders(blitWgsl, tileWgsl, radixWgsl) {
        if (!blitWgsl || !tileWgsl) return;
        const drawable = this.drawable ?? this.failedDrawable; // a failed one gets its retry here
        this._releaseDrawableState();
        this._releaseSizeState();
        try {
            const blitModule = this.device.createShaderModule({ code: blitWgsl });
            // The blit needs no vertex buffers and no depth attachment, so it must
            // NOT use the mesh createRenderPipeline helper (which forces both).
            this.blitPipeline = this.device.createRenderPipeline({
                layout: 'auto',
                vertex: { module: blitModule, entryPoint: 'vs_main' },
                fragment: { module: blitModule, entryPoint: 'fs_main', targets: [{ format: this.format }] },
                primitive: { topology: 'triangle-list' },
            });

            const module = this.device.createShaderModule({ code: tileWgsl });
            const stage = (entryPoint) => this.device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint } });
            this.pipelines = {
                preprocess: stage('cs_preprocess'),
                scanLocal: stage('cs_scan_local'),
                scanBlocks: stage('cs_scan_blocks'),
                scanAdd: stage('cs_scan_add'),
                duplicate: stage('cs_duplicate'),
                fillPadding: stage('cs_fill_padding'),
                tileRanges: stage('cs_tile_ranges'),
                composite: stage('cs_composite'),
            };
            this.keySort.setShaders(radixWgsl);
        } catch (e) {
            console.error('SplatTileRenderer: failed to build pipelines:', e);
            this.pipelines = null;
        }
        if (drawable) this.prepare(drawable);
    }

    /** Clamp the SH degree used for shading (0 = flat DC colour). */
    setMaxShDegree(degree) {
        this.maxShDegree = Math.max(0, Math.min(3, degree | 0));
    }

    /** Relight state (see splat-relight.js); sanitised so bad input cannot reach the GPU. */
    setRelight(state) {
        this.relight = mergeSplatRelight(DEFAULT_SPLAT_RELIGHT, state ?? {});
        this._updateRelightUniform();
    }

    /** 'off' | 'tile-density' | 'normals'. Unknown modes (e.g. instanced 'points') fall back to off. */
    setDebugMode(mode) {
        this.debugMode = Object.hasOwn(TILE_DEBUG_MODES, mode) ? mode : 'off';
        if (this.debugMode !== 'tile-density') this.densityStats = null;
        this._updateRelightUniform();
    }

    _updateRelightUniform() {
        this.relightU = relightUniform(this.relight, { showNormals: this.debugMode === 'normals' });
    }

    /** Latest per-tile list-length summary, or null outside tile-density mode. */
    getDensityStats() {
        return this.debugMode === 'tile-density' ? this.densityStats : null;
    }

    /** Latest key-list usage: { entries needed, capacity, overflow }, or null before the first readback. */
    getListStats() {
        return this.listStats;
    }

    /** Stats-overlay info, same shape as SplatRenderer's. */
    getReductionInfo() {
        return { mode: 'none', sort: 'radix', visible: -1 };
    }

    prepare(drawable) {
        this._releaseDrawableState();
        if (!this._createDrawableState(drawable) && drawable) this.failedDrawable = drawable;
    }

    /** Builds this drawable's buffers. Returns false when it cannot be tiled (yet). */
    _createDrawableState(drawable) {
        if (!drawable || drawable.kind !== 'splat' || !drawable.count || !drawable.shBuffer) return false;
        if (!this.pipelines || !this.keySort.ready || !this.paramsBuffer) return false;
        if (Math.ceil(drawable.count / WORKGROUP) > MAX_WORKGROUPS_1D) {
            console.warn(`SplatTileRenderer: ${drawable.count} splats exceeds the 1D dispatch limit; use the instanced renderer.`);
            return false;
        }

        const { device } = this;
        const count = drawable.count;
        const storage = (size, extra = 0) => device.createBuffer({ size: Math.max(size, 4), usage: GPUBufferUsage.STORAGE | extra });
        this.drawable = drawable;
        this.drawableRes = {
            projected: storage(count * PROJECTED_STRIDE, GPUBufferUsage.COPY_SRC),
            offsets: storage(count * 4),
            blockSums: storage(Math.ceil(count / WORKGROUP) * 4),
            counters: storage(COUNTERS_SIZE, GPUBufferUsage.COPY_SRC),
            // Written by cs_scan_blocks, read by the radix passes as a uniform.
            radixParams: storage(RADIX_PASSES * RADIX_PARAMS_STRIDE, GPUBufferUsage.UNIFORM),
            dispatchArgs: storage(DISPATCH_ARGS_SIZE, GPUBufferUsage.INDIRECT),
        };
        this.countersReadback = new Readback(device, COUNTERS_SIZE);
        this.listStats = null;
        this._allocateList(initialCapacity(count, this.maxBindingBytes));
        return true;
    }

    _allocateList(capacity) {
        this.capacity = capacity;
        this.pendingCapacity = 0;
        this.keySort.allocate(capacity, this.drawableRes.radixParams);
        this.bindGroups = null;
    }

    _ensureSize(width, height) {
        if (this.sizeRes && this.sizeRes.width === width && this.sizeRes.height === height) return;
        this._releaseSizeState();
        const { device } = this;
        const { tilesX, tilesY } = tileGrid(width, height);
        const tiles = tilesX * tilesY;
        const outputTexture = device.createTexture({
            size: [width, height, 1],
            format: 'rgba8unorm',
            // STORAGE_BINDING: composite writes it. TEXTURE_BINDING: blit reads it.
            usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
        });
        this.sizeRes = {
            outputTexture,
            tileCounts: device.createBuffer({ size: tiles * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC }),
            // Cleared every frame: tiles with no entries must read as [0, 0).
            tileRanges: device.createBuffer({ size: tiles * 2 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC }),
            width, height, tilesX, tilesY,
        };
        this.densityReadback = new Readback(device, tiles * 4);
        this.densityStats = null;
        this.blitBindGroup = device.createBindGroup({
            layout: this.blitPipeline.getBindGroupLayout(0),
            entries: [{ binding: 0, resource: outputTexture.createView() }],
        });
        this.bindGroups = null;
    }

    _ensureBindGroups() {
        if (this.bindGroups) return;
        const { device, pipelines, paramsBuffer } = this;
        const d = this.drawableRes;
        const s = this.sizeRes;
        const listHalf = this.capacity * 4; // sorted list = first half of keys/values
        const keys = { buffer: this.keySort.keysBuffer, offset: 0, size: listHalf };
        const values = { buffer: this.keySort.valuesBuffer, offset: 0, size: listHalf };
        const group = (pipeline, entries) => device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: Object.entries(entries).map(([binding, resource]) => ({ binding: Number(binding), resource })),
        });
        const params = { buffer: paramsBuffer };

        this.bindGroups = {
            preprocess: group(pipelines.preprocess, {
                0: params,
                1: { buffer: this.drawable.storageBuffer },
                2: { buffer: this.drawable.shBuffer },
                3: { buffer: d.projected },
                8: { buffer: d.offsets },
            }),
            scanLocal: group(pipelines.scanLocal, { 0: params, 8: { buffer: d.offsets }, 9: { buffer: d.blockSums } }),
            scanBlocks: group(pipelines.scanBlocks, {
                0: params,
                9: { buffer: d.blockSums },
                10: { buffer: d.counters },
                11: { buffer: d.radixParams },
                12: { buffer: d.dispatchArgs },
            }),
            scanAdd: group(pipelines.scanAdd, { 0: params, 8: { buffer: d.offsets }, 9: { buffer: d.blockSums } }),
            duplicate: group(pipelines.duplicate, {
                0: params,
                4: { buffer: d.projected },
                8: { buffer: d.offsets },
                10: { buffer: d.counters },
                13: keys,
                14: values,
            }),
            fillPadding: group(pipelines.fillPadding, { 10: { buffer: d.counters }, 13: keys, 14: values }),
            tileRanges: group(pipelines.tileRanges, {
                0: params,
                10: { buffer: d.counters },
                15: keys,
                16: { buffer: s.tileRanges },
            }),
            composite: group(pipelines.composite, {
                0: params,
                4: { buffer: d.projected },
                5: values,
                6: s.outputTexture.createView(),
                7: { buffer: s.tileCounts },
                17: { buffer: s.tileRanges },
            }),
        };
    }

    _writeParams(frame, drawable) {
        const { device, camera, viewMatrix, projectionMatrix, width, height } = frame;
        const { tilesX, tilesY } = this.sizeRes;
        this.paramsData.fill(0);
        this.paramsData.set(projectionMatrix, 0);
        this.paramsData.set(viewMatrix, 16);
        this.paramsData[32] = width;
        this.paramsData[33] = height;
        // Buffer stride is fixed by the loaded scene; the displayed degree is
        // clamped independently (see splat-sh.wgsl).
        this.paramsU32[34] = shCoeffCount(drawable.shDegree ?? 0);
        this.paramsU32[35] = Math.min(drawable.shDegree ?? 0, this.maxShDegree);
        const eye = camera?.getPosition?.() ?? [0, 0, 0];
        this.paramsData[36] = eye[0];
        this.paramsData[37] = eye[1];
        this.paramsData[38] = eye[2];
        this.paramsU32[39] = drawable.count;
        this.paramsU32[40] = tilesX;
        this.paramsU32[41] = tilesY;
        this.paramsU32[42] = TILE_DEBUG_MODES[this.debugMode];
        this.paramsU32[43] = 32 - tileBitsFor(tilesX * tilesY); // depthBits
        this.paramsU32[44] = this.capacity;
        writeRelightParams(this.paramsData, this.paramsU32, RELIGHT_PARAMS_OFFSET, this.relightU);
        device.queue.writeBuffer(this.paramsBuffer, 0, this.paramsData);
    }

    record(frame, drawable) {
        if (!drawable || drawable.kind !== 'splat' || !drawable.count) return;
        if (!this.blitPipeline || !this.pipelines) return;
        if (drawable !== this.drawable && drawable !== this.failedDrawable) this.prepare(drawable);
        if (!this.drawableRes || !this.keySort.keysBuffer) return;
        if (this.pendingCapacity > this.capacity) this._allocateList(this.pendingCapacity);

        const { encoder, targetView, width, height } = frame;
        this._ensureSize(width, height);
        this._ensureBindGroups();
        this._writeParams(frame, drawable);

        const { pipelines, bindGroups } = this;
        const d = this.drawableRes;
        const splatGroups = Math.ceil(drawable.count / WORKGROUP);

        encoder.clearBuffer(this.sizeRes.tileRanges);

        {
            const ts = frame.gpuTimer?.span('preprocess');
            const pass = encoder.beginComputePass(ts ? { timestampWrites: ts } : {});
            pass.setPipeline(pipelines.preprocess);
            pass.setBindGroup(0, bindGroups.preprocess);
            pass.dispatchWorkgroups(splatGroups);
            pass.end();
        }

        // Binning, split into three timed passes (bin / radix / ranges) so the
        // stats show which stage costs what. Within a pass WebGPU orders
        // dispatches and syncs storage writes between them.
        {
            const ts = frame.gpuTimer?.span('bin');
            const pass = encoder.beginComputePass(ts ? { timestampWrites: ts } : {});
            pass.setPipeline(pipelines.scanLocal);
            pass.setBindGroup(0, bindGroups.scanLocal);
            pass.dispatchWorkgroups(splatGroups);
            pass.setPipeline(pipelines.scanBlocks);
            pass.setBindGroup(0, bindGroups.scanBlocks);
            pass.dispatchWorkgroups(1);
            pass.setPipeline(pipelines.scanAdd);
            pass.setBindGroup(0, bindGroups.scanAdd);
            pass.dispatchWorkgroups(splatGroups);
            pass.setPipeline(pipelines.duplicate);
            pass.setBindGroup(0, bindGroups.duplicate);
            pass.dispatchWorkgroups(splatGroups);
            pass.setPipeline(pipelines.fillPadding);
            pass.setBindGroup(0, bindGroups.fillPadding);
            pass.dispatchWorkgroups(LIST_BLOCK / WORKGROUP);
            pass.end();
        }
        {
            const ts = frame.gpuTimer?.span('radix');
            const pass = encoder.beginComputePass(ts ? { timestampWrites: ts } : {});
            this.keySort.record(pass, d.dispatchArgs);
            pass.end();
        }
        {
            const ts = frame.gpuTimer?.span('ranges');
            const pass = encoder.beginComputePass(ts ? { timestampWrites: ts } : {});
            pass.setPipeline(pipelines.tileRanges);
            pass.setBindGroup(0, bindGroups.tileRanges);
            pass.dispatchWorkgroupsIndirect(d.dispatchArgs, TILE_RANGE_ARGS_OFFSET);
            pass.end();
        }

        {
            const ts = frame.gpuTimer?.span('composite');
            const pass = encoder.beginComputePass(ts ? { timestampWrites: ts } : {});
            pass.setPipeline(pipelines.composite);
            pass.setBindGroup(0, bindGroups.composite);
            pass.dispatchWorkgroups(this.sizeRes.tilesX, this.sizeRes.tilesY);
            pass.end();
        }

        this.countersReadback.copy(encoder, d.counters);
        if (this.debugMode === 'tile-density') this.densityReadback.copy(encoder, this.sizeRes.tileCounts);

        const pass = encoder.beginRenderPass({
            colorAttachments: [{
                view: targetView,
                clearValue: { r: 0, g: 0, b: 0, a: 1 },
                loadOp: 'clear',
                storeOp: 'store',
            }],
        });
        pass.setPipeline(this.blitPipeline);
        pass.setBindGroup(0, this.blitBindGroup);
        pass.draw(3); // fullscreen triangle
        pass.end();
    }

    /** Called by the scene after queue.submit(): maps this frame's readback copies. */
    afterSubmit() {
        const counters = this.countersReadback;
        counters?.map(([, needed, overflowed]) => {
            if (counters !== this.countersReadback) return; // drawable changed mid-map
            this.listStats = { entries: needed, capacity: this.capacity, overflow: overflowed === 1 };
            const next = grownCapacity(this.capacity, needed, this.maxBindingBytes);
            if (next > this.capacity) this.pendingCapacity = Math.max(this.pendingCapacity, next);
        });
        const density = this.densityReadback;
        density?.map((counts) => {
            // A resize swaps in a new readback; drop results for the old grid.
            if (density === this.densityReadback && this.debugMode === 'tile-density') {
                this.densityStats = summarizeTileCounts(counts);
            }
        });
    }

    /**
     * Test/diagnostic hook: copies back the last frame's binning state so it can
     * be checked against tile-binning.js. Not used on the render path.
     * @returns {Promise<null | {
     *   counters: Uint32Array, tileRanges: Uint32Array, keys: Uint32Array,
     *   values: Uint32Array, projected: Float32Array, tilesX: number, tilesY: number,
     *   depthBits: number, capacity: number }>}
     */
    async readDebugState() {
        const d = this.drawableRes;
        const s = this.sizeRes;
        if (!d || !s || !this.keySort.keysBuffer) return null;
        const { device } = this;
        const sources = {
            counters: [d.counters, COUNTERS_SIZE],
            tileRanges: [s.tileRanges, s.tilesX * s.tilesY * 2 * 4],
            keys: [this.keySort.keysBuffer, this.capacity * 4],
            values: [this.keySort.valuesBuffer, this.capacity * 4],
            projected: [d.projected, this.drawable.count * PROJECTED_STRIDE],
        };
        const encoder = device.createCommandEncoder();
        const staging = {};
        for (const [name, [buffer, size]] of Object.entries(sources)) {
            staging[name] = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            encoder.copyBufferToBuffer(buffer, 0, staging[name], 0, size);
        }
        device.queue.submit([encoder.finish()]);
        const out = {
            tilesX: s.tilesX,
            tilesY: s.tilesY,
            depthBits: 32 - tileBitsFor(s.tilesX * s.tilesY),
            capacity: this.capacity,
        };
        for (const [name, buffer] of Object.entries(staging)) {
            await buffer.mapAsync(GPUMapMode.READ);
            const bytes = buffer.getMappedRange().slice(0);
            out[name] = name === 'projected' ? new Float32Array(bytes) : new Uint32Array(bytes);
            buffer.unmap();
            buffer.destroy();
        }
        return out;
    }

    _releaseDrawableState() {
        this.keySort.release();
        if (this.drawableRes) {
            for (const buffer of Object.values(this.drawableRes)) buffer.destroy?.();
        }
        this.drawableRes = null;
        this.countersReadback?.destroy();
        this.countersReadback = null;
        this.capacity = 0;
        this.pendingCapacity = 0;
        this.listStats = null;
        this.bindGroups = null;
        this.drawable = null;
        this.failedDrawable = null;
    }

    _releaseSizeState() {
        if (this.sizeRes) {
            this.sizeRes.outputTexture.destroy?.();
            this.sizeRes.tileCounts.destroy?.();
            this.sizeRes.tileRanges.destroy?.();
        }
        this.sizeRes = null;
        this.densityReadback?.destroy();
        this.densityReadback = null;
        this.densityStats = null;
        this.blitBindGroup = null;
        this.bindGroups = null;
    }

    /**
     * Frees this renderer's per-drawable buffers. The drawable's own storage/SH
     * buffers belong to SplatRenderer, which the scene releases alongside this.
     */
    releaseDrawable() {
        this._releaseDrawableState();
    }

    destroy() {
        this._releaseDrawableState();
        this._releaseSizeState();
        this.keySort.destroy();
        this.paramsBuffer?.destroy?.();
        this.paramsBuffer = null;
    }
}
