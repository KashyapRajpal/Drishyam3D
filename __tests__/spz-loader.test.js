/**
 * @jest-environment node
 */
import zlib from 'zlib';
import {
    SPZ_MAGIC, isSpz, isGzip, parseSpz, loadSpzCloud, decompressGzip,
} from '../scripts/engine/spz-loader.js';
import { SH_C0 } from '../scripts/engine/ply-loader.js';
import { createSplatPipeline } from '../scripts/engine/splat-pipeline.js';

const FRAC = 12;

// Builds an uncompressed spz stream from per-point descriptions.
function buildSpz({ version, shDegree = 1, points }) {
    const shDim = [0, 3, 8, 15, 24][shDegree];
    const rotBytes = version >= 3 ? 4 : 3;
    const n = points.length;
    const size = 16 + n * (9 + 1 + 3 + 3 + rotBytes + shDim * 3);
    const buf = new ArrayBuffer(size);
    const v = new DataView(buf);
    const b = new Uint8Array(buf);
    v.setUint32(0, SPZ_MAGIC, true);
    v.setUint32(4, version, true);
    v.setUint32(8, n, true);
    b[12] = shDegree; b[13] = FRAC;
    const posOff = 16, aOff = posOff + n * 9, cOff = aOff + n, sOff = cOff + n * 3;
    const rOff = sOff + n * 3, shOff = rOff + n * rotBytes;
    points.forEach((p, i) => {
        p.pos.forEach((x, a) => {
            const fixed = Math.round(x * (1 << FRAC)) & 0xffffff;
            const o = posOff + i * 9 + a * 3;
            b[o] = fixed & 255; b[o + 1] = (fixed >> 8) & 255; b[o + 2] = (fixed >> 16) & 255;
        });
        b[aOff + i] = p.alpha;
        b.set(p.color, cOff + i * 3);
        b.set(p.scale, sOff + i * 3);
        b.set(p.rot, rOff + i * rotBytes);
        b.set(p.sh ?? [], shOff + i * shDim * 3);
    });
    return buf;
}

// smallest-three encoder: q = [x,y,z,w]
function packSmallest(q) {
    let largest = 0;
    for (let k = 1; k < 4; k++) if (Math.abs(q[k]) > Math.abs(q[largest])) largest = k;
    const s = q[largest] < 0 ? -1 : 1;
    // The decoder reads the highest k from the lowest field, so insert in increasing k.
    let c2 = largest;
    for (let k = 0; k < 4; k++) {
        if (k === largest) continue;
        const val = s * q[k];
        const mag = Math.round(511 * Math.abs(val) / Math.SQRT1_2);
        c2 = ((c2 << 10) | ((val < 0 ? 1 : 0) << 9) | mag) >>> 0;
    }
    return [c2 & 255, (c2 >>> 8) & 255, (c2 >>> 16) & 255, (c2 >>> 24) & 255];
}

const norm = (q) => { const l = Math.hypot(...q); return q.map((x) => x / l); };
const Q = norm([0.2, -0.4, 0.3, 0.8]); // x,y,z,w

const basePoints = (version) => [
    {
        pos: [1.5, -2.25, 0.5], alpha: 255, color: [128, 200, 50], scale: [160, 176, 144],
        rot: version >= 3 ? packSmallest(Q) : Q.slice(0, 3).map((x) => Math.round((x + 1) * 127.5)),
        sh: [200, 128, 128, 128, 60, 128, 128, 128, 255],
    },
    {
        pos: [-0.5, 1, 2], alpha: 128, color: [0, 255, 128], scale: [100, 100, 100],
        rot: version >= 3 ? packSmallest([0, 0, 0, 1]) : [128, 128, 128],
        sh: new Array(9).fill(128),
    },
    {
        pos: [0, 0, -3], alpha: 0, color: [128, 128, 128], scale: [128, 128, 128],
        rot: version >= 3 ? packSmallest([1, 0, 0, 0]) : [255, 128, 128],
        sh: new Array(9).fill(0),
    },
];

const sameQuat = (a, b, tol) => {
    const dot = Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]);
    expect(dot).toBeGreaterThan(1 - tol);
};

describe.each([2, 3])('parseSpz v%i', (version) => {
    const cloud = parseSpz(buildSpz({ version, points: basePoints(version) }));

    test('counts and degree', () => {
        expect(cloud.count).toBe(3);
        expect(cloud.shDegree).toBe(1);
        expect(cloud.shCoeffs.length).toBe(3 * 9);
    });

    test('positions: fixed point, converted RUB -> RDF (y,z negated) — explicit point', () => {
        const p = cloud.positions;
        expect(p[0]).toBeCloseTo(1.5, 3);
        expect(p[1]).toBeCloseTo(2.25, 3); // stored -2.25 -> +2.25
        expect(p[2]).toBeCloseTo(-0.5, 3); // stored 0.5 -> -0.5
        expect(p[6 + 2]).toBeCloseTo(3, 3);
    });

    test('opacity is post-sigmoid alpha/255', () => {
        expect(cloud.opacities[0]).toBeCloseTo(1, 5);
        expect(cloud.opacities[1]).toBeCloseTo(128 / 255, 5);
        expect(cloud.opacities[2]).toBe(0);
    });

    test('scales are linear exp(b/16-10)', () => {
        expect(cloud.scales[0]).toBeCloseTo(Math.exp(0), 5);
        expect(cloud.scales[1]).toBeCloseTo(Math.exp(1), 5);
        expect(cloud.scales[2]).toBeCloseTo(Math.exp(-1), 5);
    });

    test('colors follow 0.5 + SH_C0*f_dc', () => {
        const fdc = (128 / 255 - 0.5) / 0.15;
        expect(cloud.colors[0]).toBeCloseTo(0.5 + SH_C0 * fdc, 5);
        expect(cloud.colors[3]).toBeCloseTo(0.5 + SH_C0 * (-0.5 / 0.15), 5);
    });

    test('rotation: unit, wxyz, y/z conjugated by the RUB->RDF flip', () => {
        const r = cloud.rotations;
        expect(Math.hypot(r[0], r[1], r[2], r[3])).toBeCloseTo(1, 5);
        expect(r[0]).toBeGreaterThanOrEqual(0);
        // expected wxyz after flip: (w, x, -y, -z)
        sameQuat([r[0], r[1], r[2], r[3]], [Q[3], Q[0], -Q[1], -Q[2]], version >= 3 ? 1e-4 : 1e-3);
        // identity stays identity; 180deg-about-x (w=0) stays about x
        sameQuat([r[4], r[5], r[6], r[7]], [1, 0, 0, 0], 1e-4);
    });

    test('SH rest: (b-128)/128, rgb innermost, with RDF sign flips', () => {
        const s = cloud.shCoeffs;
        // coefficient 0 (flipped), channel r: (200-128)/128 -> negated
        expect(s[0]).toBeCloseTo(-72 / 128, 5);
        // coefficient 1 (flipped, z), channel g slot 4: (60-128)/128 -> negated
        expect(s[4]).toBeCloseTo(68 / 128, 5);
        // coefficient 2 (unflipped), channel b: (255-128)/128
        expect(s[8]).toBeCloseTo(127 / 128, 5);
        expect(s[1]).toBeCloseTo(0, 5);
    });

    test('bounds', () => {
        expect(cloud.bounds.radius).toBeGreaterThan(0);
    });
});

describe('parseSpz errors', () => {
    test('bad magic', () => {
        const buf = buildSpz({ version: 3, points: basePoints(3) });
        new DataView(buf).setUint32(0, 0x12345678, true);
        expect(() => parseSpz(buf)).toThrow(/bad magic/);
    });
    test('unsupported version names the version', () => {
        const buf = buildSpz({ version: 3, points: basePoints(3) });
        new DataView(buf).setUint32(4, 4, true);
        expect(() => parseSpz(buf)).toThrow(/version 4/);
        new DataView(buf).setUint32(4, 9, true);
        expect(() => parseSpz(buf)).toThrow(/version 9/);
    });
    test('truncated data', () => {
        const buf = buildSpz({ version: 3, points: basePoints(3) });
        expect(() => parseSpz(buf.slice(0, buf.byteLength - 5))).toThrow(/truncated/);
        expect(() => parseSpz(new ArrayBuffer(8))).toThrow(/header/);
    });
});

describe('gzip handling', () => {
    const raw = buildSpz({ version: 3, points: basePoints(3) });
    const gz = zlib.gzipSync(Buffer.from(raw));
    const gzAb = gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength);

    test('sniff', () => {
        expect(isGzip(new Uint8Array(gzAb))).toBe(true);
        expect(isSpz(gzAb)).toBe(true);
        expect(isSpz(new TextEncoder().encode('ply\nformat').buffer)).toBe(false);
        expect(isSpz(raw)).toBe(true); // raw NGSP (v4-style) is routed so it errors clearly
    });

    test('loadSpzCloud decompresses and parses', async () => {
        if (typeof DecompressionStream === 'undefined') {
            expect(parseSpz(new Uint8Array(zlib.gunzipSync(gz)).buffer.slice(0)).count).toBe(3);
            return;
        }
        expect((await decompressGzip(gzAb)).byteLength).toBe(raw.byteLength);
        expect((await loadSpzCloud(gzAb)).count).toBe(3);
    });

    test('pipeline.loadAsync sniffs spz and returns a payload', async () => {
        if (typeof DecompressionStream === 'undefined') return;
        const payload = await createSplatPipeline().loadAsync(gzAb.slice(0), true);
        expect(payload.count).toBe(3);
        expect(payload.packed).toBeTruthy();
    });
});
