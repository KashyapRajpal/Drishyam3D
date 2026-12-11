import { Camera } from '../scripts/engine/camera.js';
import { createLookAtMatrix } from '../scripts/engine/matrix.js';

// Mock canvas
const mockCanvas = {
  addEventListener: jest.fn(),
  removeEventListener: jest.fn(),
  getBoundingClientRect: () => ({
    left: 0,
    top: 0,
    right: 800,
    bottom: 600,
    width: 800,
    height: 600,
  }),
};

describe('Camera', () => {
  let camera;

  beforeEach(() => {
    camera = new Camera(mockCanvas);
  });

  test('should initialize with default values', () => {
    expect(camera.position).toEqual([0, 0, 5]);
    expect(camera.target).toEqual([0, 0, 0]);
    expect(camera.up).toEqual([0, 1, 0]);
    expect(camera.zoom).toBe(5);
    expect(camera.rotation).toEqual({ x: 0, y: 0 });
  });

  test('updateViewMatrix should update the view matrix', () => {
    const initialViewMatrix = camera.getViewMatrix();
    camera.zoom = 10;
    camera.rotation.y = Math.PI / 4;
    camera.updateViewMatrix();
    const updatedViewMatrix = camera.getViewMatrix();
    expect(updatedViewMatrix).not.toEqual(initialViewMatrix);
  });

  test('getViewMatrix should return the current view matrix', () => {
    const eye = [0, 0, 5];
    const target = [0, 0, 0];
    const up = [0, 1, 0];
    camera.updateViewMatrix();
    const expectedMatrix = createLookAtMatrix(eye, target, up);
    const actualMatrix = camera.getViewMatrix();
    for (let i = 0; i < expectedMatrix.length; i++) {
        expect(actualMatrix[i]).toBeCloseTo(expectedMatrix[i]);
    }
  });

  test('state round-trips and destroy removes registered listeners once', () => {
    camera.target = [1, 2, 3];
    camera.setPose(0.2, -0.4, 7);
    const state = camera.getState();
    const second = new Camera(mockCanvas);
    second.setState(state);
    expect(second.getState()).toEqual(state);

    second.destroy();
    second.destroy();
    expect(mockCanvas.removeEventListener).toHaveBeenCalledWith('mousedown', second.boundHandlers.mousedown);
    expect(mockCanvas.removeEventListener).toHaveBeenCalledWith('wheel', second.boundHandlers.wheel);
  });

  test('reset restores the default orbit after user interaction', () => {
    camera.target = [3, 2, 1];
    camera.up = [0, 0, 1];
    camera.minZoom = 0.01;
    camera.maxZoom = 2;
    camera.setPose(0.7, 2.1, 1.5);

    camera.reset();

    expect(camera.target).toEqual([0, 0, 0]);
    expect(camera.up).toEqual([0, 1, 0]);
    expect(camera.rotation).toEqual({ x: 0, y: 0 });
    expect(camera.zoom).toBe(5);
    expect(camera.minZoom).toBe(1);
    expect(camera.maxZoom).toBe(20);
    expect(camera.getPosition()).toEqual([0, 0, 5]);
  });

  test('resetScene loads a cube and resets the camera', async () => {
    const { resetScene } = await import('../scripts/engine/scene-ops.js');
    const cube = { kind: 'cube' };
    const engine = { scene: { loadGeometry: jest.fn() }, camera };
    camera.setPose(1, 1, 8);

    await resetScene({ engine, geometryFactory: { createCube: () => cube } });

    expect(engine.scene.loadGeometry).toHaveBeenCalledWith(cube);
    expect(camera.rotation).toEqual({ x: 0, y: 0 });
    expect(camera.zoom).toBe(5);
  });
});
