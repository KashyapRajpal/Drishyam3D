import {
  createTextureFromUrl,
  createTextureFromImageBitmap,
  initWebGPU,
  formatAdapterLabel,
  normalizePowerPreference,
  POWER_PREFERENCES,
  DEFAULT_POWER_PREFERENCE,
} from '../scripts/engine/webgpu-helpers.js';

describe('WebGPU Helpers', () => {
  const mockTexture = { id: 'texture' };
  const mockDevice = {
    createTexture: jest.fn(() => mockTexture),
    queue: {
      copyExternalImageToTexture: jest.fn(),
    },
  };

  beforeEach(() => {
    jest.clearAllMocks();
    global.GPUTextureUsage = {
      TEXTURE_BINDING: 1,
      COPY_DST: 2,
      RENDER_ATTACHMENT: 4,
    };
  });

  test('createTextureFromImageBitmap uploads bitmap to GPU texture', () => {
    const imageBitmap = { width: 8, height: 4 };
    const texture = createTextureFromImageBitmap(mockDevice, imageBitmap);

    expect(texture).toBe(mockTexture);
    expect(mockDevice.createTexture).toHaveBeenCalledTimes(1);
    expect(mockDevice.queue.copyExternalImageToTexture).toHaveBeenCalledWith(
      { source: imageBitmap },
      { texture: mockTexture },
      [8, 4]
    );
  });

  test('createTextureFromUrl throws on non-ok HTTP response', async () => {
    global.fetch = jest.fn(async () => ({
      ok: false,
      status: 404,
      statusText: 'Not Found',
    }));

    await expect(createTextureFromUrl(mockDevice, 'https://example.com/missing.png'))
      .rejects
      .toThrow('Failed to fetch texture');
  });

  test('createTextureFromUrl fetches, decodes, and uploads texture', async () => {
    const mockBlob = {};
    global.fetch = jest.fn(async () => ({
      ok: true,
      blob: async () => mockBlob,
    }));
    global.createImageBitmap = jest.fn(async () => ({ width: 16, height: 16 }));

    const texture = await createTextureFromUrl(mockDevice, 'https://example.com/tex.png');

    expect(texture).toBe(mockTexture);
    expect(global.fetch).toHaveBeenCalledWith('https://example.com/tex.png');
    expect(global.createImageBitmap).toHaveBeenCalledWith(mockBlob);
    expect(mockDevice.queue.copyExternalImageToTexture).toHaveBeenCalledTimes(1);
  });

  describe('power preference', () => {
    test('exposes the two supported preferences with discrete as the default', () => {
      expect(POWER_PREFERENCES).toEqual(['high-performance', 'low-power']);
      expect(DEFAULT_POWER_PREFERENCE).toBe('high-performance');
    });

    test('normalizePowerPreference keeps supported values and falls back otherwise', () => {
      expect(normalizePowerPreference('low-power')).toBe('low-power');
      expect(normalizePowerPreference('high-performance')).toBe('high-performance');
      expect(normalizePowerPreference('turbo')).toBe(DEFAULT_POWER_PREFERENCE);
      expect(normalizePowerPreference(undefined)).toBe(DEFAULT_POWER_PREFERENCE);
      expect(normalizePowerPreference(null)).toBe(DEFAULT_POWER_PREFERENCE);
    });
  });

  describe('formatAdapterLabel', () => {
    test('upper-cases known vendor ids and appends the architecture', () => {
      expect(formatAdapterLabel({ vendor: 'amd', architecture: 'rdna-1' })).toBe('AMD rdna-1');
      expect(formatAdapterLabel({ vendor: 'intel', architecture: 'gen-9' })).toBe('Intel gen-9');
      expect(formatAdapterLabel({ vendor: 'nvidia', architecture: 'ampere' })).toBe('NVIDIA ampere');
      expect(formatAdapterLabel({ vendor: 'apple', architecture: 'metal-3' })).toBe('Apple metal-3');
    });

    test('keeps unknown vendors as reported', () => {
      expect(formatAdapterLabel({ vendor: 'ARM', architecture: 'valhall' })).toBe('ARM valhall');
    });

    test('uses the description when vendor and architecture are both empty', () => {
      expect(formatAdapterLabel({ vendor: '', architecture: '', description: '  Some   GPU  ' })).toBe('Some GPU');
    });

    test('reports Unknown GPU when nothing is known', () => {
      expect(formatAdapterLabel(null)).toBe('Unknown GPU');
      expect(formatAdapterLabel(undefined)).toBe('Unknown GPU');
      expect(formatAdapterLabel({})).toBe('Unknown GPU');
      expect(formatAdapterLabel({ vendor: '  ', architecture: '' })).toBe('Unknown GPU');
    });

    test('never produces double spaces or edge whitespace', () => {
      expect(formatAdapterLabel({ vendor: ' amd ', architecture: ' rdna-1 ' })).toBe('AMD rdna-1');
      expect(formatAdapterLabel({ vendor: 'amd', architecture: '' })).toBe('AMD');
    });
  });

  describe('initWebGPU', () => {
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

    function installNavigator(gpu) {
      Object.defineProperty(globalThis, 'navigator', { value: { gpu }, configurable: true, writable: true });
    }

    function makeCanvas() {
      const context = { configure: jest.fn() };
      return { canvas: { getContext: jest.fn(() => context) }, context };
    }

    function makeAdapter(extra = {}) {
      return {
        features: new Set(),
        limits: { maxStorageBufferBindingSize: 1024, maxBufferSize: 2048 },
        requestDevice: jest.fn(async () => ({ id: 'device' })),
        ...extra,
      };
    }

    afterEach(() => {
      if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
      else delete globalThis.navigator;
    });

    test('defaults to high-performance and passes it to requestAdapter', async () => {
      const requestAdapter = jest.fn(async () => makeAdapter({ info: { vendor: 'amd', architecture: 'rdna-1', device: '', description: '' } }));
      installNavigator({ requestAdapter, getPreferredCanvasFormat: () => 'bgra8unorm' });
      const { canvas } = makeCanvas();

      const result = await initWebGPU(canvas);

      expect(requestAdapter).toHaveBeenCalledWith({ powerPreference: 'high-performance' });
      expect(result.powerPreference).toBe('high-performance');
    });

    test('passes an explicit low-power preference through', async () => {
      const requestAdapter = jest.fn(async () => makeAdapter());
      installNavigator({ requestAdapter, getPreferredCanvasFormat: () => 'bgra8unorm' });
      const { canvas } = makeCanvas();

      const result = await initWebGPU(canvas, { powerPreference: 'low-power' });

      expect(requestAdapter).toHaveBeenCalledWith({ powerPreference: 'low-power' });
      expect(result.powerPreference).toBe('low-power');
    });

    test('an invalid preference falls back to the default', async () => {
      const requestAdapter = jest.fn(async () => makeAdapter());
      installNavigator({ requestAdapter, getPreferredCanvasFormat: () => 'bgra8unorm' });
      const { canvas } = makeCanvas();

      const result = await initWebGPU(canvas, { powerPreference: 'ultra' });

      expect(requestAdapter).toHaveBeenCalledWith({ powerPreference: 'high-performance' });
      expect(result.powerPreference).toBe('high-performance');
    });

    test('copies adapterInfo from adapter.info into a plain object', async () => {
      const info = {
        vendor: 'amd',
        architecture: 'rdna-1',
        device: 'Radeon Pro 5500M',
        description: 'AMD Radeon',
      };
      installNavigator({
        requestAdapter: jest.fn(async () => makeAdapter({ info })),
        getPreferredCanvasFormat: () => 'bgra8unorm',
      });
      const { canvas } = makeCanvas();

      const result = await initWebGPU(canvas);

      expect(result.adapterInfo).toEqual(info);
      expect(Object.getPrototypeOf(result.adapterInfo)).toBe(Object.prototype);
    });

    test('falls back to requestAdapterInfo when adapter.info is absent', async () => {
      const requestAdapterInfo = jest.fn(async () => ({ vendor: 'intel', architecture: 'gen-9', device: '', description: '' }));
      installNavigator({
        requestAdapter: jest.fn(async () => makeAdapter({ requestAdapterInfo })),
        getPreferredCanvasFormat: () => 'bgra8unorm',
      });
      const { canvas } = makeCanvas();

      const result = await initWebGPU(canvas);

      expect(requestAdapterInfo).toHaveBeenCalled();
      expect(result.adapterInfo).toEqual({ vendor: 'intel', architecture: 'gen-9', device: '', description: '' });
    });

    test('a throwing requestAdapterInfo yields a null adapterInfo without failing init', async () => {
      installNavigator({
        requestAdapter: jest.fn(async () => makeAdapter({
          requestAdapterInfo: jest.fn(async () => { throw new Error('denied'); }),
        })),
        getPreferredCanvasFormat: () => 'bgra8unorm',
      });
      const { canvas } = makeCanvas();

      const result = await initWebGPU(canvas);

      expect(result.adapterInfo).toBeNull();
      expect(result.device).toEqual({ id: 'device' });
    });

    test('adapterInfo is null when the adapter exposes no info at all', async () => {
      installNavigator({
        requestAdapter: jest.fn(async () => makeAdapter()),
        getPreferredCanvasFormat: () => 'bgra8unorm',
      });
      const { canvas } = makeCanvas();

      const result = await initWebGPU(canvas);

      expect(result.adapterInfo).toBeNull();
    });
  });
});
