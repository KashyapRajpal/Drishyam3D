/**
 * @file PostChain — runs an ordered stack of fullscreen effect passes over an
 *       offscreen scene colour texture, last pass writing to the swapchain.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 *
 * Work is cached so an unchanged stack costs no GPU object creation per frame:
 *   - the usable pass plan is memoised per depth availability (setStack/setCatalog reset it);
 *   - each pass slot keeps its uniform buffer contents and uploads them only when the
 *     pass, its buffer, or the frame size / clip planes change;
 *   - each slot's bind group is rebuilt only when its pipeline, uniform buffer, input
 *     view or depth view changes (the target view is only a colour attachment, so it
 *     never invalidates a bind group).
 */
import { createRenderTargetTexture } from '../webgpu-helpers.js';
import { effectUniformFloats, packEffectParamsInto } from './effect-pragmas.js';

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
        this.pipelines = new Map();   // effect id -> GPURenderPipeline (null when it failed to compile)
        this.plans = [null, null];    // usable pass plan, indexed by Number(hasDepth); null = not built
        this.uniformBuffers = [];     // one per pass slot (queue writes all land before submit)
        this.slots = [];              // per pass slot: last uploaded params and last bind group
        this.pingPong = [null, null];
        this.pingViews = [];          // views of pingPong, recreated together with the textures
        this.pingSize = [0, 0];
        this.destroyed = false;
    }

    setCatalog(catalog) {
        this.catalog = catalog;
        this._destroyPipelines();
    }

    setStack(stack) {
        // Copied down to params: the caller keeps its objects, so later mutation of
        // them cannot change what is recorded.
        this.stack = Array.isArray(stack) ? stack.map((e) => ({ ...e, params: { ...e?.params } })) : [];
        this._invalidatePlans();
    }

    /** True only when at least one enabled effect can actually run. */
    isActive({ hasDepth = false } = {}) {
        // Pipelines are resolved here too, so a shader that failed to compile makes
        // the chain inactive (direct render) instead of leaving the swapchain unwritten.
        return !this.destroyed && this._usablePlan(!!hasDepth).length > 0;
    }

    /** Passes whose pipeline exists, memoised until the stack or catalog changes. */
    _usablePlan(hasDepth) {
        const key = hasDepth ? 1 : 0;
        if (!this.plans[key]) {
            this.plans[key] = planPasses(this.stack, this.catalog, { hasDepth })
                .filter((p) => this._pipelineFor(p.effect));
        }
        return this.plans[key];
    }

    _invalidatePlans() {
        this.plans = [null, null];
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
            this.pingViews[i] = this.pingPong[i].createView();
        }
        this.pingSize = [width, height];
    }

    /**
     * Uploads one pass's header + params (+ derived block) unless the slot already
     * holds exactly that upload. Returns the slot's uniform buffer.
     */
    _uploadParams(slot, pass, { width, height, near, far }) {
        const { params, derived } = pass.effect;
        const floats = effectUniformFloats(params, derived?.floats);
        const buffer = this._uniformBuffer(slot, floats * 4);
        const cached = this.slots[slot] ?? (this.slots[slot] = {});
        const unchanged = cached.pass === pass && cached.buffer === buffer
            && cached.width === width && cached.height === height
            && cached.near === near && cached.far === far;
        if (unchanged) return buffer;

        if (!cached.data || cached.data.length !== floats) cached.data = new Float32Array(floats);
        packEffectParamsInto(cached.data, params, pass.entry.params, {
            texelX: 1 / width,
            texelY: 1 / height,
            // Multi-pass effects alternate H, V, ...; single-pass ones ignore it.
            dirX: pass.index % 2 === 0 ? 1 : 0,
            dirY: pass.index % 2 === 0 ? 0 : 1,
            near, far, width, height,
        }, derived);
        this.device.queue.writeBuffer(buffer, 0, cached.data);
        Object.assign(cached, { pass, buffer, width, height, near, far });
        return buffer;
    }

    /** Bind group for a slot; reused while its pipeline, buffer and input views are the same objects. */
    _bindGroupFor(slot, pass, { buffer, input, depth }) {
        const cached = this.slots[slot];
        const pipeline = this.pipelines.get(pass.effect.id);
        if (cached.group && cached.pipeline === pipeline && cached.bindBuffer === buffer
            && cached.input === input && cached.depth === depth) {
            return cached.group;
        }
        const entries = [
            { binding: 0, resource: { buffer } },
            { binding: 1, resource: input },
        ];
        if (pass.effect.requiresDepth) entries.push({ binding: 2, resource: depth });
        cached.group = this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries });
        Object.assign(cached, { pipeline, bindBuffer: buffer, input, depth });
        return cached.group;
    }

    /**
     * Records every active pass. Returns false (recording nothing) if no pass is
     * usable, so the caller can fall back to a direct copy. With a `gpuTimer`, each
     * pass is timed as `post-<effectId>`; spans past the timer's budget are null and
     * that pass stays untimed.
     */
    record(encoder, { sourceView, depthView = null, targetView, width, height, near, far, gpuTimer = null }) {
        if (this.destroyed) return false;
        const passes = this._usablePlan(!!depthView);
        if (!passes.length) return false;
        if (passes.length > 1) this._ensurePingPong(width, height);

        passes.forEach((p, slot) => {
            const last = slot === passes.length - 1;
            const input = slot === 0 ? sourceView : this.pingViews[(slot - 1) % 2];
            const output = last ? targetView : this.pingViews[slot % 2];

            const buffer = this._uploadParams(slot, p, { width, height, near, far });
            const bindGroup = this._bindGroupFor(slot, p, {
                buffer,
                input,
                depth: p.effect.requiresDepth ? depthView : null,
            });

            const ts = gpuTimer?.span(`post-${p.effect.id}`);
            const pass = encoder.beginRenderPass({
                colorAttachments: [{ view: output, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
                ...(ts ? { timestampWrites: ts } : {}),
            });
            pass.setPipeline(this.pipelines.get(p.effect.id));
            pass.setBindGroup(0, bindGroup);
            pass.draw(3);
            pass.end();
        });
        return true;
    }

    _destroyPipelines() {
        this.pipelines.clear();
        this._invalidatePlans();
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        for (const t of this.pingPong) t?.destroy();
        for (const b of this.uniformBuffers) b?.destroy();
        this.pingPong = [null, null];
        this.pingViews = [];
        this.uniformBuffers = [];
        this.slots = [];
        this._destroyPipelines();
    }
}
