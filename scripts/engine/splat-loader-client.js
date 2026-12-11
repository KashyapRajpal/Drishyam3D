/**
 * @file Main-thread client for the splat-processing Web Worker.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 *
 * Owns the Worker instance and correlates request/response messages by id,
 * exposing promise-based `load` (splat .ply/.spz) and `parseMeshPly` (triangle
 * mesh .ply) calls. When Workers are unavailable the same pure parsers run
 * synchronously on the calling thread, so the API stays async either way.
 *
 * If the Worker crashes (`error`), or a message cannot be deserialized, every
 * in-flight request rejects, the Worker is terminated, and all later requests
 * run inline. The client does not try to recreate a Worker that has failed.
 *
 * This module is the ONLY place that touches `import.meta` (via the literal
 * `new Worker(new URL('./splat-worker.js', import.meta.url), ...)` that Vite
 * statically rewrites). Callers import it *dynamically* so it never enters
 * Jest's babel graph (cf. geometry.js).
 */

import { createSplatPipeline } from './splat-pipeline.js';
import { parseMeshPly } from './mesh-ply-loader.js';

/**
 * Default Worker factory. Returns null when Workers do not exist (Jest, SSR).
 * Kept as the literal `new Worker(new URL(...))` form so Vite bundles the worker.
 */
function createDefaultWorker() {
    if (typeof Worker === 'undefined') return null;
    return new Worker(new URL('./splat-worker.js', import.meta.url), { type: 'module' });
}

/**
 * @param {{ createWorker?: () => (Worker|null) }} [options] `createWorker` is
 *        injectable so tests can supply a fake Worker.
 * @returns {{
 *   load: (arrayBuffer: ArrayBuffer, flipY: boolean) => Promise<object>,
 *   parseMeshPly: (arrayBuffer: ArrayBuffer) => Promise<object>,
 *   destroy: () => void,
 * }}  The ArrayBuffer passed to either call is transferred to the Worker when one
 *     is in use, so the caller must not reuse it.
 */
export function createSplatLoaderClient({ createWorker = createDefaultWorker } = {}) {
    let worker = null;
    let inline = null; // synchronous fallback pipeline
    let workerFailed = false; // set once a Worker crashes; never recreated
    let nextId = 1;
    const pending = new Map();

    // Settles every in-flight request with `message`, then retires the Worker.
    function retireWorker(message) {
        const dead = worker;
        worker = null;
        workerFailed = true;
        dead?.terminate();
        const err = new Error(message);
        for (const entry of pending.values()) entry.reject(err);
        pending.clear();
    }

    function attach(w) {
        // Events from a retired Worker are ignored: only the current one may settle requests.
        w.onmessage = (event) => {
            if (worker !== w) return;
            const { id, ok, payload, error } = event.data ?? {};
            const entry = pending.get(id);
            if (!entry) return;
            pending.delete(id);
            if (ok) entry.resolve(payload);
            else entry.reject(new Error(error || 'Splat worker failed.'));
        };
        w.onerror = (event) => {
            if (worker === w) retireWorker(event?.message || 'Splat worker crashed.');
        };
        // The failing message has no usable id, so treat it like a crash.
        w.onmessageerror = () => {
            if (worker === w) retireWorker('Splat worker message could not be deserialized.');
        };
    }

    function ensureBackend() {
        if (worker || inline) return;
        try {
            worker = workerFailed ? null : createWorker();
        } catch {
            worker = null;
        }
        if (worker) attach(worker);
        else inline = createSplatPipeline();
    }

    // Runs one request on the worker, or on this thread if there is no worker.
    // `runInline` receives the pipeline and returns the result (sync or async).
    function request(type, fields, transfer, runInline) {
        ensureBackend();
        if (inline) {
            // Same code on this thread. Wrapping in an async IIFE turns sync
            // throws into rejections, matching the worker path.
            return (async () => runInline(inline))();
        }
        return new Promise((resolve, reject) => {
            const id = nextId++;
            pending.set(id, { resolve, reject });
            try {
                worker.postMessage({ id, type, ...fields }, transfer);
            } catch (err) {
                pending.delete(id);
                reject(err);
            }
        });
    }

    return {
        load(arrayBuffer, flipY) {
            return request(
                'load',
                { buffer: arrayBuffer, flipY },
                arrayBuffer ? [arrayBuffer] : [],
                (pipeline) => pipeline.loadAsync(arrayBuffer, flipY),
            );
        },
        parseMeshPly(arrayBuffer) {
            return request(
                'mesh-ply',
                { buffer: arrayBuffer },
                arrayBuffer ? [arrayBuffer] : [],
                () => parseMeshPly(arrayBuffer),
            );
        },
        destroy() {
            const dead = worker;
            worker = null;
            inline = null;
            dead?.terminate();
            const err = new Error('Splat loader was destroyed.');
            for (const entry of pending.values()) entry.reject(err);
            pending.clear();
        },
    };
}

let shared = null;

/**
 * One client for the whole thread, so callers that share it use a single
 * splat worker rather than one per call site.
 * @returns {ReturnType<typeof createSplatLoaderClient>}
 */
export function getSharedSplatLoader() {
    if (!shared) shared = createSplatLoaderClient();
    return shared;
}
