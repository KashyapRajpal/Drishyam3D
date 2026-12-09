/**
 * @file MeshRenderer — opaque indexed-triangle path for the WebGPU backend.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 */
import { Renderer } from './renderer.js';
import { createIdentityMatrix } from '../matrix.js';
import {
    MATRIX_UNIFORM_SIZE,
    MATERIAL_UNIFORM_SIZE,
    createUniformBuffer,
    createDefaultTexture,
    createSampler,
    createDepthTexture,
    createBindGroup,
} from '../webgpu-helpers.js';

const LEGACY_UNTEXTURED_COLOR = Object.freeze([0.5, 0.5, 1, 1]);
const WHITE = Object.freeze([1, 1, 1, 1]);
const IDENTITY_MATRIX = createIdentityMatrix();
const legacyPrimitiveLists = new WeakMap();

/**
 * `out = a * b` for column-major 4x4 matrices, written in place. Same operations
 * in the same order as matrix.js multiplyMatrices, so the result is bit-identical
 * to it. `out` must not alias `a` or `b`. Shared with the hybrid renderer.
 */
export function multiplyMatricesInto(out, a, b) {
    const a00 = a[0], a01 = a[1], a02 = a[2], a03 = a[3];
    const a10 = a[4], a11 = a[5], a12 = a[6], a13 = a[7];
    const a20 = a[8], a21 = a[9], a22 = a[10], a23 = a[11];
    const a30 = a[12], a31 = a[13], a32 = a[14], a33 = a[15];
    for (let c = 0; c < 16; c += 4) {
        const b0 = b[c], b1 = b[c + 1], b2 = b[c + 2], b3 = b[c + 3];
        out[c] = b0 * a00 + b1 * a10 + b2 * a20 + b3 * a30;
        out[c + 1] = b0 * a01 + b1 * a11 + b2 * a21 + b3 * a31;
        out[c + 2] = b0 * a02 + b1 * a12 + b2 * a22 + b3 * a32;
        out[c + 3] = b0 * a03 + b1 * a13 + b2 * a23 + b3 * a33;
    }
    return out;
}

/** True when two equal-length arrays hold identical bits (Uint32 views). */
export function sameWords(a, b) {
    for (let i = 0; i < a.length; i += 1) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

/**
 * CPU copy of one uniform block. `data` is what gets uploaded, `words` is the
 * same bytes as u32 for exact compares and integer fields, and `uploaded` holds
 * the bytes last sent to the queue, so flushUniformMirror can skip unchanged data.
 */
export function createUniformMirror(buffer, byteSize) {
    const data = new Float32Array(byteSize / 4);
    return {
        buffer,
        data,
        words: new Uint32Array(data.buffer),
        uploaded: new Uint32Array(byteSize / 4),
        written: false,
    };
}

/** Uploads the mirror only when its bytes differ from the last upload. */
export function flushUniformMirror(queue, mirror) {
    if (mirror.written && sameWords(mirror.words, mirror.uploaded)) return;
    mirror.uploaded.set(mirror.words);
    mirror.written = true;
    queue.writeBuffer(mirror.buffer, 0, mirror.data);
}

/**
 * Adapts old `{buffers, texture, vertexCount}` meshes without mutating them.
 * New glTF drawables already expose one entry per primitive instance.
 */
export function getMeshPrimitives(drawable) {
    if (Array.isArray(drawable?.primitives)) return drawable.primitives;
    if (!drawable?.buffers) return [];
    const cached = legacyPrimitiveLists.get(drawable);
    if (cached) return cached;
    const hasTexture = !!drawable.texture;
    const primitives = [{
        buffers: drawable.buffers,
        texture: drawable.texture ?? null,
        indexCount: drawable.vertexCount ?? 0,
        indexFormat: drawable.indexFormat ?? 'uint16',
        material: drawable.material || { baseColor: hasTexture ? WHITE : LEGACY_UNTEXTURED_COLOR },
        worldMatrix: createIdentityMatrix(),
        instanceIndex: 0,
    }];
    legacyPrimitiveLists.set(drawable, primitives);
    return primitives;
}

function destroyOnce(resource, destroyedResources) {
    if (!resource || destroyedResources.has(resource)) return;
    destroyedResources.add(resource);
    resource.destroy?.();
}

export class MeshRenderer extends Renderer {
    get kind() { return 'mesh'; }

    constructor(device, format) {
        super(device, format);
        this.pipeline = null;
        this.sampler = null;
        this.defaultTexture = null;
        this.depthTexture = null;
        this.depthView = null;
        this.depthWidth = 0;
        this.depthHeight = 0;
        this.drawableStates = new WeakMap();
        this.liveStates = new Set();
        this.releasedDrawables = new WeakSet();
        this.destroyedResources = new WeakSet();
        this.destroyed = false;
    }

    init() {
        if (this.destroyed || this.sampler) return;
        this.sampler = createSampler(this.device);
        this.defaultTexture = createDefaultTexture(this.device);
    }

    /** Set the render pipeline; its layout invalidates every cached bind group. */
    setPipeline(pipeline) {
        this.pipeline = pipeline;
        for (const state of this.liveStates) {
            for (const primitiveState of state.primitiveStates) primitiveState.bindGroup = null;
        }
    }

    _destroyState(state) {
        if (!state || state.released) return;
        state.released = true;
        for (const primitiveState of state.primitiveStates) {
            destroyOnce(primitiveState.matrixBuffer, this.destroyedResources);
            destroyOnce(primitiveState.materialBuffer, this.destroyedResources);
        }
        this.liveStates.delete(state);
    }

    _createState(drawable, primitives) {
        const state = {
            drawable,
            primitives,
            released: false,
            primitiveStates: primitives.map(() => {
                const matrixBuffer = createUniformBuffer(this.device, MATRIX_UNIFORM_SIZE);
                const materialBuffer = createUniformBuffer(this.device, MATERIAL_UNIFORM_SIZE);
                const matrixData = new Float32Array(32);
                return {
                    matrixBuffer,
                    materialBuffer,
                    matrixData,
                    // Views into matrixData, so the multiplies write straight into the upload.
                    modelViewMatrix: matrixData.subarray(16, 32),
                    effectiveWorld: new Float32Array(16),
                    material: createUniformMirror(materialBuffer, MATERIAL_UNIFORM_SIZE),
                    bindGroup: null,
                    boundTexture: null,
                };
            }),
        };
        this.drawableStates.set(drawable, state);
        this.liveStates.add(state);
        this.releasedDrawables.delete(drawable);
        return state;
    }

    prepare(drawable) {
        if (!drawable || this.destroyed) return;
        const primitives = getMeshPrimitives(drawable);
        const current = this.drawableStates.get(drawable);
        if (current && current.primitives.length === primitives.length
            && current.primitives.every((primitive, index) => primitive === primitives[index])) return;
        this._destroyState(current);
        this._createState(drawable, primitives);
    }

    _ensureState(drawable) {
        this.prepare(drawable);
        return this.drawableStates.get(drawable);
    }

    _ensureDepthTexture(width, height) {
        if (this.depthTexture && this.depthWidth === width && this.depthHeight === height) return;
        destroyOnce(this.depthTexture, this.destroyedResources);
        this.depthTexture = createDepthTexture(this.device, width, height);
        this.depthView = this.depthTexture.createView();
        this.depthWidth = width;
        this.depthHeight = height;
    }

    /** Depth of the last recorded frame (sampleable as texture_depth_2d), or null. */
    getDepthView() {
        return this.depthView;
    }

    _updatePrimitiveState(frame, primitive, primitiveState) {
        const userModel = frame.sceneState.modelViewMatrix || IDENTITY_MATRIX;
        const instanceWorld = primitive.worldMatrix || IDENTITY_MATRIX;
        multiplyMatricesInto(primitiveState.effectiveWorld, userModel, instanceWorld);
        multiplyMatricesInto(primitiveState.modelViewMatrix, frame.viewMatrix, primitiveState.effectiveWorld);
        primitiveState.matrixData.set(frame.projectionMatrix, 0);
        frame.device.queue.writeBuffer(primitiveState.matrixBuffer, 0, primitiveState.matrixData);

        const hasTexture = primitive.texture ? 1 : 0;
        const baseColor = primitive.material?.baseColor || (hasTexture ? WHITE : LEGACY_UNTEXTURED_COLOR);
        const material = primitiveState.material;
        material.data.fill(0);
        material.data.set(baseColor, 0);
        material.words[4] = hasTexture;
        flushUniformMirror(frame.device.queue, material);

        const texture = primitive.texture || this.defaultTexture;
        if (!primitiveState.bindGroup || primitiveState.boundTexture !== texture) {
            primitiveState.bindGroup = createBindGroup(frame.device, this.pipeline, {
                matrixBuffer: primitiveState.matrixBuffer,
                materialBuffer: primitiveState.materialBuffer,
                sampler: this.sampler,
                texture,
            });
            primitiveState.boundTexture = texture;
        }
    }

    record(frame, drawable) {
        if (!this.pipeline || !drawable || this.destroyed) return;
        const state = this._ensureState(drawable);
        if (!state?.primitives.length) return;
        this._ensureDepthTexture(frame.width, frame.height);

        state.primitives.forEach((primitive, index) => {
            this._updatePrimitiveState(frame, primitive, state.primitiveStates[index]);
        });

        const pass = frame.encoder.beginRenderPass({
            colorAttachments: [{
                view: frame.targetView,
                clearValue: { r: 0, g: 0, b: 0, a: 1 },
                loadOp: 'clear',
                storeOp: 'store',
            }],
            depthStencilAttachment: {
                view: this.depthView,
                depthClearValue: 1,
                depthLoadOp: 'clear',
                depthStoreOp: 'store',
            },
        });

        pass.setPipeline(this.pipeline);
        state.primitives.forEach((primitive, index) => {
            pass.setBindGroup(0, state.primitiveStates[index].bindGroup);
            pass.setVertexBuffer(0, primitive.buffers.position);
            pass.setVertexBuffer(1, primitive.buffers.normal);
            pass.setVertexBuffer(2, primitive.buffers.texCoord);
            pass.setIndexBuffer(primitive.buffers.indices, primitive.indexFormat ?? 'uint16');
            pass.drawIndexed(primitive.indexCount);
        });
        pass.end();
    }

    releaseDrawable(drawable) {
        if (!drawable || this.releasedDrawables.has(drawable)) return;
        this.releasedDrawables.add(drawable);
        this._destroyState(this.drawableStates.get(drawable));
        for (const primitive of getMeshPrimitives(drawable)) {
            destroyOnce(primitive.buffers?.position, this.destroyedResources);
            destroyOnce(primitive.buffers?.normal, this.destroyedResources);
            destroyOnce(primitive.buffers?.texCoord, this.destroyedResources);
            destroyOnce(primitive.buffers?.indices, this.destroyedResources);
            if (primitive.texture && primitive.texture !== this.defaultTexture) {
                destroyOnce(primitive.texture, this.destroyedResources);
            }
        }
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        for (const state of [...this.liveStates]) this.releaseDrawable(state.drawable);
        destroyOnce(this.depthTexture, this.destroyedResources);
        destroyOnce(this.defaultTexture, this.destroyedResources);
        this.depthTexture = null;
        this.depthView = null;
        this.defaultTexture = null;
    }
}
