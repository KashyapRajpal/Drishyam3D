import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { transformSync } from '@babel/core';

const CLIENT_PATH = path.resolve(__dirname, '../scripts/engine/splat-loader-client.js');

/**
 * Loads the real splat-loader-client.js under Jest. Its `import.meta.url` (the Vite
 * worker URL) is a syntax error in Jest's CJS wrapper, so this compiles the module
 * here with that one expression replaced by a literal. Everything else is the
 * production code; the default Worker URL is the only thing that differs.
 */
function loadSplatLoaderClient() {
  const source = fs.readFileSync(CLIENT_PATH, 'utf8')
    .replace(/import\.meta\.url/g, JSON.stringify(pathToFileURL(CLIENT_PATH).href));
  const { code } = transformSync(source, {
    filename: CLIENT_PATH,
    configFile: path.resolve(__dirname, '../babel.config.js'),
    babelrc: false,
  });
  const dir = path.dirname(CLIENT_PATH);
  const requireFromClient = (specifier) => require(path.resolve(dir, specifier));
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', code)(requireFromClient, mod, mod.exports);
  return mod.exports;
}

const { createSplatLoaderClient, getSharedSplatLoader } = loadSplatLoaderClient();

/**
 * Stand-in for a Worker. Records posted messages and lets a test deliver replies,
 * a worker-level error (crash), or a message-deserialization failure.
 */
class FakeWorker {
  constructor() {
    this.posted = [];
    this.terminated = false;
    this.onmessage = null;
    this.onerror = null;
    this.onmessageerror = null;
  }

  postMessage(data, transfer) {
    this.posted.push({ data, transfer });
  }

  terminate() {
    this.terminated = true;
  }

  reply(id, payload) {
    this.onmessage({ data: { id, ok: true, payload } });
  }

  fail(id, error) {
    this.onmessage({ data: { id, ok: false, error } });
  }

  crash(message) {
    this.onerror({ message });
  }
}

/** Factory that records every FakeWorker it creates, in order. */
function fakeWorkerFactory() {
  const workers = [];
  const createWorker = () => {
    const w = new FakeWorker();
    workers.push(w);
    return w;
  };
  return { workers, createWorker };
}

/** Binary little-endian PLY with a single triangle (a mesh, for parseMeshPly). */
function triangleMeshPly() {
  const header = 'ply\nformat binary_little_endian 1.0\nelement vertex 3\n' +
    'property float x\nproperty float y\nproperty float z\n' +
    'element face 1\nproperty list uchar int vertex_indices\nend_header\n';
  const body = new DataView(new ArrayBuffer(36 + 13));
  [[0, 0, 0], [1, 0, 0], [0, 1, 0]].forEach((p, i) => p.forEach((v, k) => body.setFloat32(i * 12 + k * 4, v, true)));
  body.setUint8(36, 3);
  [0, 1, 2].forEach((v, k) => body.setInt32(37 + k * 4, v, true));
  const head = new TextEncoder().encode(header);
  const out = new Uint8Array(head.length + body.byteLength);
  out.set(head, 0);
  out.set(new Uint8Array(body.buffer), head.length);
  return out.buffer;
}

/** Binary little-endian PLY of bare xyz points (a splat cloud for load). */
function pointCloudPly(points) {
  const header = `ply\nformat binary_little_endian 1.0\nelement vertex ${points.length}\n` +
    'property float x\nproperty float y\nproperty float z\nend_header\n';
  const body = new DataView(new ArrayBuffer(points.length * 12));
  points.forEach((p, i) => p.forEach((v, k) => body.setFloat32(i * 12 + k * 4, v, true)));
  const head = new TextEncoder().encode(header);
  const out = new Uint8Array(head.length + body.byteLength);
  out.set(head, 0);
  out.set(new Uint8Array(body.buffer), head.length);
  return out.buffer;
}

describe('createSplatLoaderClient', () => {
  test('runs inline when no Worker global exists (Jest / SSR)', async () => {
    expect(globalThis.Worker).toBeUndefined();
    const client = createSplatLoaderClient();
    const mesh = await client.parseMeshPly(triangleMeshPly());
    expect(Array.from(mesh.indices)).toEqual([0, 1, 2]);

    const payload = await client.load(pointCloudPly([[1, 2, 3], [-1, 0, 1]]), false);
    expect(payload.count).toBe(2);
    client.destroy();
  });

  test('posts typed requests with the buffer as a transferable', () => {
    const { workers, createWorker } = fakeWorkerFactory();
    const client = createSplatLoaderClient({ createWorker });
    const buf = triangleMeshPly();
    client.parseMeshPly(buf).catch(() => {}); // rejected by destroy() below
    const [w] = workers;
    expect(w.posted).toHaveLength(1);
    expect(w.posted[0].data).toMatchObject({ type: 'mesh-ply' });
    expect(w.posted[0].transfer).toEqual([buf]);
    client.destroy();
  });

  test('resolves each request with the reply carrying its id', async () => {
    const { workers, createWorker } = fakeWorkerFactory();
    const client = createSplatLoaderClient({ createWorker });
    const a = client.parseMeshPly(triangleMeshPly());
    const b = client.load(pointCloudPly([[0, 0, 0]]), true);
    const [w] = workers;
    const [idA, idB] = w.posted.map((m) => m.data.id);
    w.reply(idB, { count: 1 });
    w.reply(idA, { vertexCount: 3 });
    await expect(a).resolves.toEqual({ vertexCount: 3 });
    await expect(b).resolves.toEqual({ count: 1 });
    client.destroy();
  });

  test('a worker error response rejects only that request', async () => {
    const { workers, createWorker } = fakeWorkerFactory();
    const client = createSplatLoaderClient({ createWorker });
    const bad = client.parseMeshPly(triangleMeshPly());
    const good = client.parseMeshPly(triangleMeshPly());
    const [w] = workers;
    const [idBad, idGood] = w.posted.map((m) => m.data.id);
    w.fail(idBad, 'PLY is not a triangle mesh (no vertex/face data).');
    w.reply(idGood, { vertexCount: 3 });
    await expect(bad).rejects.toThrow(/not a triangle mesh/);
    await expect(good).resolves.toEqual({ vertexCount: 3 });
    expect(w.terminated).toBe(false);
    client.destroy();
  });

  test('a worker crash rejects in-flight requests, terminates the worker, and later requests run inline', async () => {
    const { workers, createWorker } = fakeWorkerFactory();
    const client = createSplatLoaderClient({ createWorker });
    const inFlightMesh = client.parseMeshPly(triangleMeshPly());
    const inFlightLoad = client.load(pointCloudPly([[0, 0, 0]]), false);
    const [w] = workers;

    w.crash('worker script failed');
    await expect(inFlightMesh).rejects.toThrow('worker script failed');
    await expect(inFlightLoad).rejects.toThrow('worker script failed');
    expect(w.terminated).toBe(true);

    // Later requests must not be posted to the dead worker (they would never settle).
    const postedBefore = w.posted.length;
    const mesh = await client.parseMeshPly(triangleMeshPly());
    expect(Array.from(mesh.indices)).toEqual([0, 1, 2]);
    const payload = await client.load(pointCloudPly([[1, 1, 1]]), false);
    expect(payload.count).toBe(1);
    expect(w.posted.length).toBe(postedBefore);
    expect(workers).toHaveLength(1); // the failed worker is not recreated
    client.destroy();
  });

  test('a message that cannot be deserialized is handled like a crash', async () => {
    const { workers, createWorker } = fakeWorkerFactory();
    const client = createSplatLoaderClient({ createWorker });
    const pending = client.parseMeshPly(triangleMeshPly());
    const [w] = workers;
    w.onmessageerror({});
    await expect(pending).rejects.toThrow(/could not be deserialized/);
    expect(w.terminated).toBe(true);
    const mesh = await client.parseMeshPly(triangleMeshPly());
    expect(mesh.vertexCount).toBe(3);
    client.destroy();
  });

  test('a worker that cannot be constructed falls back to inline', async () => {
    const createWorker = () => {
      throw new Error('CSP blocked worker');
    };
    const client = createSplatLoaderClient({ createWorker });
    const mesh = await client.parseMeshPly(triangleMeshPly());
    expect(mesh.vertexCount).toBe(3);
    client.destroy();
  });

  test('a synchronous postMessage failure rejects that request', async () => {
    const client = createSplatLoaderClient({
      createWorker: () => {
        const w = new FakeWorker();
        w.postMessage = () => {
          throw new Error('DataCloneError');
        };
        return w;
      },
    });
    await expect(client.parseMeshPly(triangleMeshPly())).rejects.toThrow('DataCloneError');
    client.destroy();
  });

  test('destroy rejects pending requests and terminates the worker; the next request starts a fresh one', async () => {
    const { workers, createWorker } = fakeWorkerFactory();
    const client = createSplatLoaderClient({ createWorker });
    const pending = client.parseMeshPly(triangleMeshPly());
    const [first] = workers;
    client.destroy();
    await expect(pending).rejects.toThrow(/destroyed/);
    expect(first.terminated).toBe(true);

    client.parseMeshPly(triangleMeshPly()).catch(() => {});
    expect(workers).toHaveLength(2);
    client.destroy();
  });
});

describe('getSharedSplatLoader', () => {
  test('returns one client per thread', () => {
    expect(getSharedSplatLoader()).toBe(getSharedSplatLoader());
  });
});

describe('splat-worker message handling', () => {
  // The worker module assigns `self.onmessage` when it is required, so a fake
  // `self` records what it posts back. Its handler runs with that fake global.
  let savedSelf;
  beforeEach(() => {
    savedSelf = globalThis.self;
  });
  afterEach(() => {
    globalThis.self = savedSelf;
  });

  function loadWorker() {
    const posted = [];
    const fakeSelf = { postMessage: (data, transfer) => posted.push({ data, transfer }), onmessage: null };
    globalThis.self = fakeSelf;
    jest.isolateModules(() => {
      require('../scripts/engine/splat-worker.js');
    });
    return { posted, send: (data) => fakeSelf.onmessage({ data }) };
  }

  test("'mesh-ply' replies with the parsed mesh and transfers its typed arrays", async () => {
    const { posted, send } = loadWorker();
    await send({ id: 7, type: 'mesh-ply', buffer: triangleMeshPly() });
    const [{ data, transfer }] = posted;
    expect(data).toMatchObject({ id: 7, ok: true });
    expect(Array.from(data.payload.indices)).toEqual([0, 1, 2]);
    expect(transfer).toEqual([
      data.payload.positions.buffer, data.payload.normals.buffer,
      data.payload.texCoords.buffer, data.payload.indices.buffer,
    ]);
  });

  test("'load' replies with the splat payload and transfers packed + positions", async () => {
    const { posted, send } = loadWorker();
    await send({ id: 8, type: 'load', buffer: pointCloudPly([[1, 2, 3], [0, 0, 0]]), flipY: true });
    const [{ data, transfer }] = posted;
    expect(data).toMatchObject({ id: 8, ok: true });
    expect(data.payload.count).toBe(2);
    expect(transfer).toEqual([data.payload.packed.buffer, data.payload.positions.buffer]);
  });

  test('a parse failure replies with ok: false and the error message', async () => {
    const { posted, send } = loadWorker();
    const head = new TextEncoder().encode('ply\nformat binary_little_endian 1.0\nelement vertex 1\nproperty float x\nend_header\n');
    const bytes = new Uint8Array(head.length + 4); // one float32 vertex, no faces
    bytes.set(head, 0);
    await send({ id: 9, type: 'mesh-ply', buffer: bytes.buffer });
    expect(posted[0].data).toEqual({ id: 9, ok: false, error: 'PLY is not a triangle mesh (no vertex/face data).' });
  });

  test('an unknown request type replies with ok: false', async () => {
    const { posted, send } = loadWorker();
    await send({ id: 10, type: 'setFlip', flipY: true });
    expect(posted[0].data).toEqual({ id: 10, ok: false, error: 'Unknown splat worker message type: setFlip' });
  });
});

describe('scene-ops loadMeshFile', () => {
  // scene-ops reaches the client through a dynamic import, which Jest would load
  // with the real (import.meta) client. Mock that module with an inline stand-in
  // that parses on this thread, so the scene-ops wiring itself runs for real.
  test('parses the .ply through the shared client and hands the mesh to the engine', async () => {
    const parsedBuffers = [];
    jest.doMock(CLIENT_PATH, () => ({
      getSharedSplatLoader: () => ({
        parseMeshPly: (buf) => {
          parsedBuffers.push(buf);
          return require('../scripts/engine/mesh-ply-loader.js').parseMeshPly(buf);
        },
      }),
    }));
    try {
      let sceneOps;
      jest.isolateModules(() => {
        sceneOps = require('../scripts/engine/scene-ops.js');
      });
      const engine = {
        loadMesh: jest.fn(({ meshData }) => ({ bounds: meshData.bounds, _name: meshData.name })),
        camera: { updateViewMatrix() {} },
      };
      const file = { name: 'Tri.ply', arrayBuffer: async () => triangleMeshPly() };
      const drawable = await sceneOps.loadMeshFile({ engine, files: [file] });

      expect(parsedBuffers).toHaveLength(1);
      expect(engine.loadMesh).toHaveBeenCalledTimes(1);
      expect(drawable._name).toBe('Tri');
      expect(Array.from(engine.loadMesh.mock.calls[0][0].meshData.indices)).toEqual([0, 1, 2]);
    } finally {
      jest.dontMock(CLIENT_PATH);
    }
  });
});
