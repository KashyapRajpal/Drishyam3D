/**
 * @file Web Worker entry point for off-main-thread splat and mesh parsing.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 *
 * A thin message wrapper around the pure, Jest-tested parsers: `createSplatPipeline`
 * (splat .ply/.spz: parse, mirror, pack) and `parseMeshPly` (triangle-mesh .ply).
 * Parsing those files runs here so the main thread never blocks.
 *
 * Protocol (request carries an `id`, echoed on the response):
 *   -> { id, type: 'load',     buffer: ArrayBuffer, flipY: boolean }  // splat payload
 *   -> { id, type: 'mesh-ply', buffer: ArrayBuffer }                  // parsed mesh
 *   <- { id, ok: true,  payload: object }
 *   <- { id, ok: false, error: string }
 * Typed arrays in the payload are transferred (zero-copy); see
 * `payloadTransferables` and `meshTransferables`.
 *
 * NOTE: no `import.meta` here — this module is bundled as a worker by Vite via
 * the literal `new Worker(new URL(...))` in splat-loader-client.js.
 */

import { createSplatPipeline, payloadTransferables } from './splat-pipeline.js';
import { parseMeshPly, meshTransferables } from './mesh-ply-loader.js';

const pipeline = createSplatPipeline();

self.onmessage = async (event) => {
    const { id, type, buffer, flipY } = event.data ?? {};
    try {
        let payload, transfer;
        if (type === 'load') {
            payload = await pipeline.loadAsync(buffer, flipY); // sniffs ply vs spz
            transfer = payloadTransferables(payload);
        } else if (type === 'mesh-ply') {
            payload = parseMeshPly(buffer);
            transfer = meshTransferables(payload);
        } else {
            throw new Error(`Unknown splat worker message type: ${type}`);
        }
        self.postMessage({ id, ok: true, payload }, transfer);
    } catch (err) {
        self.postMessage({ id, ok: false, error: err?.message ?? String(err) });
    }
};
