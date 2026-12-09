/**
 * @file TileKeySort — GPU-sized key/value radix sort for the tile renderer's
 *       (tile | depth) list.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 *
 * Reuses histogram / scan_hist / scatter from splat-radix-sort.wgsl unchanged.
 * What differs from RadixSortBackend is who sizes the sort: the list length is
 * only known on the GPU (the tile renderer's scan produces it), so the per-pass
 * RadixParams and the histogram/scatter workgroup counts are *written by a
 * compute pass* into `radixParamsBuffer` / `dispatchArgs`, and the dispatches
 * here are indirect. The CPU never reads the length back mid-frame.
 *
 * Keys arrive already encoded as u32 (no encode_keys pass), in the first half of
 * `keysBuffer`; 4 passes of 8 bits end back in the first half, sorted ascending
 * with values permuted alongside.
 */
import { RADIX_PASSES } from './radix-reference.js';

const RADIX_PARAMS_SIZE = 32;  // matches RadixParams in splat-radix-sort.wgsl
export const RADIX_PARAMS_STRIDE = 256; // one uniform slice per pass (minUniformBufferOffsetAlignment)
const RADIX_BUCKETS = 256;
const LIST_BLOCK = 4096;

export class TileKeySort {
    /** @param {GPUDevice} device */
    constructor(device) {
        this.device = device;
        this.layout = null;
        this.pipelines = null; // { histogram, scan, scatter }
        this.res = null;       // { keysBuffer, valuesBuffer, histBuffer, dummyBuffer, bindGroups, capacity }
    }

    /** @param {string} radixWgsl splat-radix-sort.wgsl */
    setShaders(radixWgsl) {
        this.release();
        if (!radixWgsl) return;
        const { device } = this;
        // Same explicit layout as RadixSortBackend, so one bind group per pass
        // (differing only in its uniform slice) drives all three entry points.
        this.layout = device.createBindGroupLayout({
            entries: [
                { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: RADIX_PARAMS_SIZE } },
                { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
                { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
                { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
                { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
            ],
        });
        const layout = device.createPipelineLayout({ bindGroupLayouts: [this.layout] });
        const module = device.createShaderModule({ code: radixWgsl });
        const stage = (entryPoint) => device.createComputePipeline({ layout, compute: { module, entryPoint } });
        this.pipelines = {
            histogram: stage('histogram'),
            scan: stage('scan_hist'),
            scatter: stage('scatter'),
        };
    }

    get ready() { return !!this.pipelines; }
    get capacity() { return this.res?.capacity ?? 0; }
    /** Keys: 2 × capacity u32; the sorted list is the first half. */
    get keysBuffer() { return this.res?.keysBuffer ?? null; }
    /** Values (splat indices), laid out like keysBuffer. */
    get valuesBuffer() { return this.res?.valuesBuffer ?? null; }

    /**
     * (Re)allocate for a list of up to `capacity` entries.
     * @param {number} capacity multiple of LIST_BLOCK
     * @param {GPUBuffer} radixParamsBuffer RADIX_PASSES slices written on the GPU
     */
    allocate(capacity, radixParamsBuffer) {
        this.release();
        if (!this.pipelines) return;
        const { device } = this;
        // COPY_SRC so the tile renderer's readDebugState() can inspect the sorted list.
        const storage = (size) => device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
        const keysBuffer = storage(capacity * 2 * 4);
        const valuesBuffer = storage(capacity * 2 * 4);
        const histBuffer = storage(RADIX_BUCKETS * (capacity / LIST_BLOCK) * 4);
        // Binding 1 (the f32 depth keys) is only read by encode_keys, which this
        // sort skips; the shared layout still needs something bound there.
        const dummyBuffer = storage(4);

        const bindGroups = [];
        for (let p = 0; p < RADIX_PASSES; p++) {
            bindGroups.push(device.createBindGroup({
                layout: this.layout,
                entries: [
                    { binding: 0, resource: { buffer: radixParamsBuffer, offset: p * RADIX_PARAMS_STRIDE, size: RADIX_PARAMS_SIZE } },
                    { binding: 1, resource: { buffer: dummyBuffer } },
                    { binding: 2, resource: { buffer: keysBuffer } },
                    { binding: 3, resource: { buffer: valuesBuffer } },
                    { binding: 4, resource: { buffer: histBuffer } },
                ],
            }));
        }
        this.res = { keysBuffer, valuesBuffer, histBuffer, dummyBuffer, bindGroups, capacity };
    }

    /**
     * Records the 4 radix passes into an open compute pass.
     * @param {GPUComputePassEncoder} pass
     * @param {GPUBuffer} dispatchArgs indirect args; [0..3) = (blockCount, 1, 1)
     */
    record(pass, dispatchArgs) {
        if (!this.res) return;
        const { bindGroups } = this.res;
        for (let p = 0; p < RADIX_PASSES; p++) {
            pass.setBindGroup(0, bindGroups[p]);
            pass.setPipeline(this.pipelines.histogram);
            pass.dispatchWorkgroupsIndirect(dispatchArgs, 0);
            pass.setPipeline(this.pipelines.scan);
            pass.dispatchWorkgroups(1);
            pass.setPipeline(this.pipelines.scatter);
            pass.dispatchWorkgroupsIndirect(dispatchArgs, 0);
        }
    }

    release() {
        if (!this.res) return;
        this.res.keysBuffer.destroy?.();
        this.res.valuesBuffer.destroy?.();
        this.res.histBuffer.destroy?.();
        this.res.dummyBuffer.destroy?.();
        this.res = null;
    }

    destroy() {
        this.release();
        this.pipelines = null;
        this.layout = null;
    }
}
