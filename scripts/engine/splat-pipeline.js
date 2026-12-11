/**
 * @file Splat-processing pipeline: parse -> (optional) mirror -> normalize -> pack.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 *
 * Pure (no GPU, no Worker, no `import.meta`) so it runs identically on the main
 * thread, inside `splat-worker.js`, and under Jest. It retains nothing between
 * calls: the parsed cloud lives only for the duration of one `load`, so a
 * million-splat file does not keep a second ~236 MB copy of its attributes
 * alive. The Y-flip is applied here, at load time only.
 *
 * The output `payload` carries everything the GPU side needs (see
 * webgpu-facade.js `buildSplatDrawable`): the interleaved `packed` buffer, the
 * source-degree SH coefficients (the device's storage limit is only known on the
 * main thread, so degree fitting happens there), plus `count`/`bounds`/`positions`.
 */

import { parsePly, mirrorYInPlace, normalizeInPlace } from './ply-loader.js';
import { packSplats } from './splat-helpers.js';
import { isSpz, loadSpzCloud } from './spz-loader.js';
import { buildCullGrid } from './ordering/spatial/grid.js';

/**
 * ArrayBuffers in a payload that can be transferred (zero-copy) across a
 * `postMessage` boundary. Every array here owns its buffer (`packed` is freshly
 * allocated; `positions`/`shCoeffs` belong to the cloud, which is then dropped).
 * @param {ReturnType<ReturnType<typeof createSplatPipeline>['load']>} payload
 * @returns {ArrayBuffer[]}
 */
export function payloadTransferables(payload) {
    if (!payload) return [];
    const transfers = [payload.packed.buffer, payload.positions.buffer];
    if (payload.shCoeffs) transfers.push(payload.shCoeffs.buffer);
    return transfers;
}

/**
 * Creates a stateless pipeline: each call parses, transforms and packs one cloud.
 * @returns {{
 *   load: (arrayBuffer: ArrayBuffer, flipY: boolean) => object,
 *   loadAsync: (arrayBuffer: ArrayBuffer, flipY: boolean) => Promise<object>,
 * }}
 */
export function createSplatPipeline() {
    // Builds the payload from a cloud that is about to be discarded, so its
    // `positions`/`shCoeffs` are handed off as they are instead of being copied.
    function buildPayload(cloud) {
        return {
            packed: packSplats(cloud),
            positions: cloud.positions,
            shCoeffs: cloud.shCoeffs ?? null,
            shDegree: cloud.shDegree,
            count: cloud.count,
            bounds: cloud.bounds,
            // Original world frame, so callers can map back out of the
            // normalized space (see normalizeInPlace).
            sourceTransform: cloud.sourceTransform ?? null,
            // Built here, off the main thread: O(count), unused until Culled is on.
            cullGrid: buildCullGrid(cloud.positions, cloud.count),
        };
    }

    // Shared tail once a cloud is parsed (RDF/3DGS convention for both formats,
    // so flipY means the same thing for .ply and .spz).
    function adopt(cloud, flipY) {
        if (flipY) mirrorYInPlace(cloud);
        // After the flip, so the cloud is already in its final orientation.
        normalizeInPlace(cloud);
        return buildPayload(cloud);
    }

    return {
        // Synchronous .ply-only entry point.
        load(arrayBuffer, flipY) {
            return adopt(parsePly(arrayBuffer), flipY);
        },

        // Format-sniffing entry point (async: .spz needs DecompressionStream).
        async loadAsync(arrayBuffer, flipY) {
            const cloud = isSpz(arrayBuffer) ? await loadSpzCloud(arrayBuffer) : parsePly(arrayBuffer);
            return adopt(cloud, flipY);
        },
    };
}
