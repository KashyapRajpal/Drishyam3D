import { SplatRenderer, RELIGHT_PARAMS_OFFSET } from '../scripts/engine/renderers/splat-renderer.js';
import { RELIGHT_VIEW } from '../scripts/engine/splat-relight.js';

const AMOUNT = RELIGHT_PARAMS_OFFSET + 7;
const VIEW = RELIGHT_PARAMS_OFFSET + 9;

// With no bind group record() uploads the params and returns before any pass,
// so the scratch it just wrote is observable without a GPU.
function recorded(setup) {
    const device = { queue: { writeBuffer: jest.fn() } };
    const renderer = new SplatRenderer(device, 'bgra8unorm');
    renderer.renderPipeline = {};
    renderer.renderParamsBuffer = {};
    setup(renderer);
    renderer.record(
        { device, encoder: {}, viewMatrix: new Float32Array(16), projectionMatrix: new Float32Array(16), width: 8, height: 8 },
        { count: 1, shDegree: 0 },
    );
    expect(device.queue.writeBuffer).toHaveBeenCalledTimes(1);
    return { f32: renderer.renderParamsData, u32: renderer.renderParamsU32 };
}

describe('SplatRenderer relight params', () => {
    test('relight off writes amount 0 and the colour view', () => {
        const { f32, u32 } = recorded(() => {});
        expect(f32[AMOUNT]).toBe(0);
        expect(u32[VIEW]).toBe(RELIGHT_VIEW.color);
    });

    test('enabled relight writes its amount', () => {
        const { f32 } = recorded((r) => r.setRelight({ enabled: true, amount: 0.25 }));
        expect(f32[AMOUNT]).toBe(0.25);
    });

    test('normals debug selects the normals view', () => {
        const { u32 } = recorded((r) => r.setDebugMode('normals'));
        expect(u32[VIEW]).toBe(RELIGHT_VIEW.normals);
    });

    test('debug modes: points and normals kept, anything else is off', () => {
        const r = new SplatRenderer({}, 'bgra8unorm');
        r.setDebugMode('normals'); expect(r.debugMode).toBe('normals');
        r.setDebugMode('points'); expect(r.debugMode).toBe('points');
        r.setDebugMode('tile-density'); expect(r.debugMode).toBe('off');
    });

    test('setRelight sanitises input', () => {
        const r = new SplatRenderer({}, 'bgra8unorm');
        r.setRelight({ enabled: true, amount: 7, ambient: -1 });
        expect(r.relight.amount).toBe(1);
        expect(r.relight.ambient).toBe(0);
    });

    test('record reuses the cached relight uniform; only setRelight/setDebugMode rebuild it', () => {
        const relight = require('../scripts/engine/splat-relight.js');
        const spy = jest.spyOn(relight, 'relightUniform');
        try {
            const device = { queue: { writeBuffer: jest.fn() } };
            const renderer = new SplatRenderer(device, 'bgra8unorm');
            renderer.renderPipeline = {};
            renderer.renderParamsBuffer = {};
            const frame = { device, encoder: {}, viewMatrix: new Float32Array(16), projectionMatrix: new Float32Array(16), width: 8, height: 8 };
            const drawable = { count: 1, shDegree: 0 };

            const first = renderer.relightU;
            spy.mockClear();
            renderer.record(frame, drawable);
            renderer.record(frame, drawable);
            expect(spy).not.toHaveBeenCalled();
            expect(renderer.relightU).toBe(first);

            renderer.setRelight({ enabled: true, amount: 0.5 });
            expect(spy).toHaveBeenCalledTimes(1);
            expect(renderer.relightU).not.toBe(first);
            expect(renderer.relightU.amount).toBe(0.5);

            renderer.setDebugMode('normals');
            expect(renderer.relightU.view).toBe(RELIGHT_VIEW.normals);
        } finally {
            spy.mockRestore();
        }
    });
});
