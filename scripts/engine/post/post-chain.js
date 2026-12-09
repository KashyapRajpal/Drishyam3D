/**
 * @file PostChain — runs an ordered stack of fullscreen effect passes over an
 *       offscreen scene colour texture, last pass writing to the swapchain.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 */
import { createRenderTargetTexture } from '../webgpu-helpers.js';
import { packEffectParams } from './effect-pragmas.js';

/** Expands the stack into concrete passes, dropping anything unusable. */
export function planPasses(stack, catalog, { hasDepth }) {
    const byId = new Map(catalog.map((effect) => [effect.id, effect]));
    const passes = [];
    for (const entry of stack) {
        if (!entry?.enabled) continue;
        const effect = byId.get(entry.id);
        if (!effect) continue;
        // Depth-hungry effects are skipped, not failed, when the renderer has none.
        if (effect.requiresDepth && !hasDepth) continue;
        for (let index = 0; index < effect.passes; index++) {
            passes.push({ effect, entry, index, count: effect.passes });
        }
    }
    return passes;
}

export class PostChain {
    constructor(device, format) {
        this.device = device;
        this.format = format;
        this.catalog = [];
        this.stack = [];
        this.pipelines = new Map();   // effect id -> GPURenderPipeline
        this.uniformBuffers = [];     // one per pass slot (queue writes all land before submit)
        this.pingPong = [null, null];
        this.pingSize = [0, 0];
        this.destroyed = false;
    }

    setCatalog(catalog) {
        this.catalog = catalog;
        this._destroyPipelines();
    }

    setStack(stack) {
        this.stack = Array.isArray(stack) ? stack.map((e) => ({ ...e })) : [];
    }

    /** True only when at least one enabled effect can actually run. */
    isActive({ hasDepth = false } = {}) {
        // Pipelines are resolved here too, so a shader that failed to compile makes
        // the chain inactive (direct render) instead of leaving the swapchain unwritten.
        return !this.destroyed
            && planPasses(this.stack, this.catalog, { hasDepth }).some((p) => this._pipelineFor(p.effect));
    }

    _pipelineFor(effect) {
        let pipeline = this.pipelines.get(effect.id);
        if (pipeline === undefined) {
            try {
                const module = this.device.createShaderModule({ code: effect.wgsl, label: `post-${effect.id}` });
                pipeline = this.device.createRenderPipeline({
                    layout: 'auto',
                    vertex: { module, entryPoint: 'vs_main' },
                    fragment: { module, entryPoint: 'fs_main', targets: [{ format: this.format }] },
                    primitive: { topology: 'triangle-list' },
                });
            } catch (e) {
                console.error(`Post effect "${effect.id}" failed to compile:`, e);
                pipeline = null; // cached so we do not retry every frame
            }
            this.pipelines.set(effect.id, pipeline);
        }
        return pipeline;
    }

    _uniformBuffer(slot, byteLength) {
        const existing = this.uniformBuffers[slot];
        if (existing && existing.size >= byteLength) return existing;
        existing?.destroy();
        const buffer = this.device.createBuffer({
            size: byteLength,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
        this.uniformBuffers[slot] = buffer;
        return buffer;
    }

    _ensurePingPong(width, height) {
        for (let i = 0; i < 2; i++) {
            if (this.pingPong[i] && this.pingSize[0] === width && this.pingSize[1] === height) continue;
            this.pingPong[i]?.destroy();
            this.pingPong[i] = createRenderTargetTexture(this.device, width, height, this.format);
        }
        this.pingSize = [width, height];
    }

    /**
     * Records every active pass. Returns false (recording nothing) if no pass is
     * usable, so the caller can fall back to a direct copy.
     */
    record(encoder, { sourceView, depthView = null, targetView, width, height, near, far }) {
        if (this.destroyed) return false;
        const passes = planPasses(this.stack, this.catalog, { hasDepth: !!depthView })
            .filter((p) => this._pipelineFor(p.effect));
        if (!passes.length) return false;
        if (passes.length > 1) this._ensurePingPong(width, height);
        const pingViews = passes.length > 1 ? this.pingPong.map((t) => t.createView()) : [];

        passes.forEach((p, slot) => {
            const last = slot === passes.length - 1;
            const input = slot === 0 ? sourceView : pingViews[(slot - 1) % 2];
            const output = last ? targetView : pingViews[slot % 2];
            const pipeline = this._pipelineFor(p.effect);

            const data = packEffectParams(p.effect.params, p.entry.params, {
                texelX: 1 / width,
                texelY: 1 / height,
                // Multi-pass effects alternate H, V, ...; single-pass ones ignore it.
                dirX: p.index % 2 === 0 ? 1 : 0,
                dirY: p.index % 2 === 0 ? 0 : 1,
                near, far, width, height,
            });
            const buffer = this._uniformBuffer(slot, data.byteLength);
            this.device.queue.writeBuffer(buffer, 0, data);

            const entries = [
                { binding: 0, resource: { buffer } },
                { binding: 1, resource: input },
            ];
            if (p.effect.requiresDepth) entries.push({ binding: 2, resource: depthView });
            const bindGroup = this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries });

            const pass = encoder.beginRenderPass({
                colorAttachments: [{ view: output, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
            });
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, bindGroup);
            pass.draw(3);
            pass.end();
        });
        return true;
    }

    _destroyPipelines() {
        this.pipelines.clear();
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        for (const t of this.pingPong) t?.destroy();
        for (const b of this.uniformBuffers) b?.destroy();
        this.pingPong = [null, null];
        this.uniformBuffers = [];
        this._destroyPipelines();
    }
}
