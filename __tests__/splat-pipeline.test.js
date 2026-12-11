import { createSplatPipeline, payloadTransferables } from '../scripts/engine/splat-pipeline.js';
import { parsePly, mirrorYInPlace, normalizeInPlace } from '../scripts/engine/ply-loader.js';
import { packSplats } from '../scripts/engine/splat-helpers.js';

const PROPS = [
  'x', 'y', 'z',
  'f_dc_0', 'f_dc_1', 'f_dc_2',
  'opacity',
  'scale_0', 'scale_1', 'scale_2',
  'rot_0', 'rot_1', 'rot_2', 'rot_3',
];

/** Builds a binary_little_endian PLY ArrayBuffer from vertex objects. */
function buildPly(vertices, props = PROPS) {
  const header =
    'ply\n' +
    'format binary_little_endian 1.0\n' +
    `element vertex ${vertices.length}\n` +
    props.map((p) => `property float ${p}`).join('\n') + '\n' +
    'end_header\n';
  const headerBytes = new TextEncoder().encode(header);
  const stride = props.length * 4;
  const body = new ArrayBuffer(vertices.length * stride);
  const dv = new DataView(body);
  vertices.forEach((v, i) => {
    props.forEach((p, j) => dv.setFloat32(i * stride + j * 4, v[p] ?? 0, true));
  });
  const out = new Uint8Array(headerBytes.length + body.byteLength);
  out.set(headerBytes, 0);
  out.set(new Uint8Array(body), headerBytes.length);
  return out.buffer;
}

const V0 = {
  x: 1, y: 2, z: 3,
  f_dc_0: 1, f_dc_1: 0, f_dc_2: -1,
  opacity: 0,
  scale_0: 0, scale_1: 1, scale_2: -1,
  rot_0: 1, rot_1: 1, rot_2: 0, rot_3: 0,
};
const V1 = {
  x: -1, y: -2, z: -3,
  f_dc_0: 0, f_dc_1: 0, f_dc_2: 0,
  opacity: 2,
  scale_0: 0, scale_1: 0, scale_2: 0,
  rot_0: 0, rot_1: 0, rot_2: 0, rot_3: 2,
};

describe('createSplatPipeline', () => {
  // The pipeline is parse -> (optional) mirror -> normalize -> pack, so every
  // expectation below normalizes too; comparing against a bare parse+pack would
  // be comparing against the pre-normalization contract.
  test('load without flip matches parse + normalize + pack', () => {
    const buf = buildPly([V0, V1]);
    const payload = createSplatPipeline().load(buf, false);

    const parsed = normalizeInPlace(parsePly(buildPly([V0, V1])));
    expect(payload.count).toBe(2);
    expect(payload.shDegree).toBe(parsed.shDegree);
    expect(payload.bounds).toEqual(parsed.bounds);
    expect(payload.sourceTransform).toEqual(parsed.sourceTransform);
    expect(Array.from(payload.positions)).toEqual(Array.from(parsed.positions));
    expect(Array.from(payload.packed)).toEqual(Array.from(packSplats(parsed)));
  });

  test('load with flipY matches parse + mirror + normalize + pack', () => {
    const payload = createSplatPipeline().load(buildPly([V0, V1]), true);

    const mirrored = normalizeInPlace(mirrorYInPlace(parsePly(buildPly([V0, V1]))));
    expect(payload.sourceTransform).toEqual(mirrored.sourceTransform);
    expect(Array.from(payload.positions)).toEqual(Array.from(mirrored.positions));
    expect(Array.from(payload.packed)).toEqual(Array.from(packSplats(mirrored)));
  });

  test('exposes no setFlip: the pipeline keeps no cloud to re-pack', () => {
    const pipeline = createSplatPipeline();
    expect(pipeline.setFlip).toBeUndefined();
    pipeline.load(buildPly([V0, V1]), false);
    expect(pipeline.setFlip).toBeUndefined();
  });

  test('payload positions own their buffer exactly, so transferring it moves nothing else', () => {
    const payload = createSplatPipeline().load(buildPly([V0, V1]), false);
    expect(payload.positions.byteOffset).toBe(0);
    expect(payload.positions.buffer.byteLength).toBe(payload.positions.byteLength);
  });

  test('each load returns its own buffers', () => {
    const pipeline = createSplatPipeline();
    const a = pipeline.load(buildPly([V0, V1]), false);
    const b = pipeline.load(buildPly([V0, V1]), false);
    // Distinct backing buffers so transferring one payload cannot detach another.
    expect(a.packed.buffer).not.toBe(b.packed.buffer);
    expect(a.positions.buffer).not.toBe(b.positions.buffer);
  });
});

describe('payloadTransferables', () => {
  test('lists packed + positions buffers, and shCoeffs when present', () => {
    const propsWithRest = PROPS.concat(
      Array.from({ length: 9 }, (_, i) => `f_rest_${i}`),
    );
    const vertex = { ...V0 };
    propsWithRest.forEach((p) => { if (!(p in vertex)) vertex[p] = 0.1; });

    const withSh = createSplatPipeline().load(buildPly([vertex], propsWithRest), false);
    expect(withSh.shCoeffs).not.toBeNull();
    expect(payloadTransferables(withSh)).toEqual([
      withSh.packed.buffer, withSh.positions.buffer, withSh.shCoeffs.buffer,
    ]);

    const noSh = createSplatPipeline().load(buildPly([V0]), false);
    expect(noSh.shCoeffs).toBeNull();
    expect(payloadTransferables(noSh)).toEqual([noSh.packed.buffer, noSh.positions.buffer]);
  });

  test('returns empty for a null payload', () => {
    expect(payloadTransferables(null)).toEqual([]);
  });
});

describe('splat pipeline cull grid', () => {
  test('the payload carries the cull grid, built in the pipeline from the final centers', () => {
    // eslint-disable-next-line global-require
    const { buildCullGrid } = require('../scripts/engine/ordering/spatial/grid.js');
    const vertices = Array.from({ length: 50 }, (_, i) => ({
      x: Math.sin(i), y: Math.cos(i * 1.3), z: i * 0.05, opacity: 1,
      scale_0: -2, scale_1: -2, scale_2: -2, rot_0: 1,
    }));
    const payload = createSplatPipeline().load(buildPly(vertices), true);
    const expected = buildCullGrid(payload.positions, payload.count);
    expect(payload.cullGrid.dim).toBe(16);
    expect(Array.from(payload.cullGrid.cellStart)).toEqual(Array.from(expected.cellStart));
    expect(Array.from(payload.cullGrid.bounds)).toEqual(Array.from(expected.bounds));
    expect(payload.cullGrid.splatOrder).toBeUndefined();
  });
});
