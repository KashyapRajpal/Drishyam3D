/**
 * @file Engine entry point — routes to the WebGL or WebGPU backend.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 */

import { initWebGPUEngine } from './webgpu-facade.js';

/**
 * Initialises the rendering engine for the given backend.
 *
 * @param {object} opts
 * @param {HTMLCanvasElement} opts.canvas
 * @param {'webgl'|'webgpu'} [opts.backend='webgl']
 * @param {object} opts.shaderSources
 *   - WebGL:  { vertex: string, fragment: string }
 *   - WebGPU: { wgsl: string }
 * @param {string} opts.scriptSource
 * @param {Function} [opts.onError]
 * @param {'high-performance'|'low-power'} [opts.powerPreference] WebGPU adapter
 *   preference (discrete vs integrated GPU). Ignored for WebGL, which has no
 *   adapter choice.
 */
export async function initEngine({ canvas, backend = 'webgl', shaderSources, scriptSource, onError, powerPreference }) {
    if (backend === 'webgpu') {
        return initWebGPUEngine({ canvas, shaderSources, scriptSource, onError, powerPreference });
    }
    // Loaded on demand: the WebGL engine (and scene.js) stays out of the main chunk.
    const { initWebGLEngine } = await import('./webgl-facade.js');
    return initWebGLEngine({ canvas, shaderSources, scriptSource, onError });
}
