import { Camera } from '../scripts/engine/camera.js';
import { createPerspectiveMatrix } from '../scripts/engine/matrix.js';
import {
    DEFAULT_AXIS_PX,
    SUN_DISTANCE,
    axisDragDelta,
    beginGizmoDrag,
    buildGizmoLayout,
    closestLineParameter,
    createGizmoView,
    directionFromAnchor,
    directionalAnchor,
    intersectRaySphere,
    normalize,
    pointInView,
    projectPoint,
    rotateByArc,
    roundVector,
    screenRay,
    sphereDragPoint,
    updateGizmoDrag,
    viewPlaneDragDelta,
    worldUnitsPerPixel,
} from '../scripts/engine/light-gizmo-math.js';

const W = 800, H = 600;
const canvas = { addEventListener: jest.fn(), removeEventListener: jest.fn() };

/** A gizmo view from the engine's own Camera + projection, like webgpu-scene builds them. */
function viewFor({ rotationX = 0, rotationY = 0, zoom = 5 } = {}) {
    const camera = new Camera(canvas);
    camera.setPose(rotationX, rotationY, zoom);
    return createGizmoView({
        viewMatrix: camera.getViewMatrix(),
        projectionMatrix: createPerspectiveMatrix(Math.PI / 4, W / H, 0.1, 100),
        width: W,
        height: H,
    });
}

const close = (a, b, digits = 4) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], digits));
const frame = { center: [0, 0, 0], radius: 1 };

describe('projection', () => {
    test('the orbit target lands at the screen centre; +x right, +y up', () => {
        const view = viewFor();
        const c = projectPoint(view, [0, 0, 0]);
        expect(c.x).toBeCloseTo(W / 2);
        expect(c.y).toBeCloseTo(H / 2);
        expect(c.inFront).toBe(true);
        expect(projectPoint(view, [1, 0, 0]).x).toBeGreaterThan(W / 2);
        expect(projectPoint(view, [0, 1, 0]).y).toBeLessThan(H / 2);
    });

    test('points behind the eye are not in front', () => {
        expect(projectPoint(viewFor(), [0, 0, 6]).inFront).toBe(false);
    });

    test('screenRay inverts projectPoint', () => {
        const view = viewFor({ rotationX: 0.3, rotationY: -0.7 });
        const p = [0.4, -0.2, 0.3];
        const s = projectPoint(view, p);
        const ray = screenRay(view, s.x, s.y);
        const toP = normalize([p[0] - ray.origin[0], p[1] - ray.origin[1], p[2] - ray.origin[2]]);
        close(ray.direction, toP);
    });

    test('worldUnitsPerPixel matches the projected size of a unit length', () => {
        const view = viewFor();
        const upp = worldUnitsPerPixel(view, [0, 0, 0]);
        const px = projectPoint(view, [1, 0, 0]).x - W / 2;
        expect(1 / upp).toBeCloseTo(px, 3);
    });

    test('createGizmoView rejects missing or empty state', () => {
        expect(createGizmoView(null)).toBeNull();
        expect(createGizmoView({ viewMatrix: new Float32Array(16), projectionMatrix: new Float32Array(16), width: 0, height: 1 })).toBeNull();
    });
});

describe('ray helpers', () => {
    test('closestLineParameter finds the nearest point; parallel lines give null', () => {
        const ray = { origin: [0, 0, 5], direction: [0, 0, -1] };
        expect(closestLineParameter(ray, [-2, 0, 0], [1, 0, 0])).toBeCloseTo(2);
        expect(closestLineParameter(ray, [0, 0, 0], [0, 0, 1])).toBeNull();
    });

    test('intersectRaySphere returns near/far hits or null', () => {
        const ray = { origin: [0, 0, 5], direction: [0, 0, -1] };
        const hits = intersectRaySphere(ray, [0, 0, 0], 1);
        expect(hits[0]).toBeCloseTo(4);
        expect(hits[1]).toBeCloseTo(6);
        expect(intersectRaySphere({ origin: [0, 3, 5], direction: [0, 0, -1] }, [0, 0, 0], 1)).toBeNull();
    });

    test('rotateByArc rotates by the from→to arc, including antipodal', () => {
        close(rotateByArc([1, 0, 0], [1, 0, 0], [0, 1, 0]), [0, 1, 0]);
        close(rotateByArc([0, 0, 1], [1, 0, 0], [0, 1, 0]), [0, 0, 1]);
        close(rotateByArc([1, 0, 0], [1, 0, 0], [-1, 0, 0]), [-1, 0, 0]);
        close(rotateByArc([0.3, 0.4, 0.5], [0, 1, 0], [0, 1, 0]), [0.3, 0.4, 0.5]);
    });

    test('normalize and roundVector', () => {
        close(normalize([0, 3, 4]), [0, 0.6, 0.8]);
        expect(normalize([0, 0, 0], [0, -2, 0])).toEqual([0, -1, 0]);
        expect(roundVector([1.23456, -0.00001, 2])).toEqual([1.235, 0, 2]);
    });
});

describe('drag mappings', () => {
    test('axisDragDelta follows the pointer along a screen-aligned axis', () => {
        const view = viewFor();
        const upp = worldUnitsPerPixel(view, [0, 0, 0]);
        const delta = axisDragDelta(view, [0, 0, 0], [1, 0, 0], [W / 2, H / 2], [W / 2 + 50, H / 2 + 30]);
        expect(delta).toBeCloseTo(50 * upp, 2); // perspective makes it near-linear; the perpendicular 30 px is ignored
    });

    test('viewPlaneDragDelta keeps the point under the pointer', () => {
        const view = viewFor({ rotationY: 0.5 });
        const start = [0.2, 0.1, 0];
        const s = projectPoint(view, start);
        const d = viewPlaneDragDelta(view, start, [s.x, s.y], [s.x + 40, s.y - 25]);
        const moved = projectPoint(view, [start[0] + d[0], start[1] + d[1], start[2] + d[2]]);
        expect(moved.x).toBeCloseTo(s.x + 40, 2);
        expect(moved.y).toBeCloseTo(s.y - 25, 2);
    });

    test('sphereDragPoint picks the hit nearest the previous point, else the silhouette', () => {
        const view = viewFor();
        const near = sphereDragPoint(view, [0, 0, 0], 1, [W / 2, H / 2], [0, 0, 1]);
        close(near, [0, 0, 1]);
        const far = sphereDragPoint(view, [0, 0, 0], 1, [W / 2, H / 2], [0, 0, -1]);
        close(far, [0, 0, -1]);
        const off = sphereDragPoint(view, [0, 0, 0], 1, [W - 1, H / 2], [0, 0, 1]);
        expect(Math.hypot(...off)).toBeCloseTo(1);
    });

    test('point light: axis drag moves only that coordinate', () => {
        const view = viewFor();
        const light = { type: 'point', position: [0, 0, 0], direction: [0, -1, 0] };
        const drag = beginGizmoDrag('x', light, frame, [W / 2, H / 2]);
        const { change } = updateGizmoDrag(drag, view, [W / 2 + 60, H / 2 + 20]);
        expect(change.position[0]).toBeGreaterThan(0);
        expect(change.position[1]).toBe(0);
        expect(change.position[2]).toBe(0);
    });

    test('point light: free drag moves in the camera plane', () => {
        const view = viewFor();
        const light = { type: 'point', position: [0, 0, 0], direction: [0, -1, 0] };
        const drag = beginGizmoDrag('free', light, frame, [W / 2, H / 2]);
        const { change } = updateGizmoDrag(drag, view, [W / 2, H / 2 - 40]);
        expect(change.position[1]).toBeGreaterThan(0);
        expect(change.position[2]).toBe(0);
    });

    test('directional anchor sits up-light of the scene centre', () => {
        close(directionalAnchor([0, -2, 0], [1, 1, 1], 3), [1, 4, 1]);
        close(directionFromAnchor([1, 4, 1], [1, 1, 1]), [0, -1, 0]);
    });

    test('the arrow-tip handle rotates the direction too', () => {
        const view = viewFor({ rotationX: 0.2 });
        const light = { type: 'directional', direction: [0, -1, 0], position: [0, 0, 0] };
        const layout = buildGizmoLayout(view, light, frame);
        const drag = beginGizmoDrag('rotate-tip', light, frame, [layout.tip.x, layout.tip.y]);
        const { change } = updateGizmoDrag(drag, view, [layout.tip.x + 40, layout.tip.y]);
        expect(Math.hypot(...change.direction)).toBeCloseTo(1, 2);
        expect(change.direction[0]).toBeLessThan(0); // tip moved right → light now shines from +x toward -x
    });

    test('directional rotate: zero motion keeps the direction; motion rotates it, staying unit', () => {
        const view = viewFor({ rotationX: 0.2 });
        const light = { type: 'directional', direction: [-0.5, -1, -0.3], position: [0, 0, 0] };
        const anchor = projectPoint(view, directionalAnchor(light.direction, frame.center, frame.radius * SUN_DISTANCE));
        let drag = beginGizmoDrag('rotate', light, frame, [anchor.x, anchor.y]);
        let result = updateGizmoDrag(drag, view, [anchor.x, anchor.y]);
        close(result.change.direction, normalize(light.direction), 2);
        drag = result.drag;
        result = updateGizmoDrag(drag, view, [anchor.x + 80, anchor.y]);
        const dir = result.change.direction;
        expect(Math.hypot(...dir)).toBeCloseTo(1, 2);
        // Sun moved right on screen → it shines more toward -x.
        expect(dir[0]).toBeLessThan(normalize(light.direction)[0]);
    });

    test('directional axis drag re-aims from the moved anchor', () => {
        const view = viewFor();
        const light = { type: 'directional', direction: [0, -1, 0], position: [0, 0, 0] };
        const anchor = projectPoint(view, [0, SUN_DISTANCE, 0]);
        const drag = beginGizmoDrag('x', light, frame, [anchor.x, anchor.y]);
        const { change } = updateGizmoDrag(drag, view, [anchor.x + 50, anchor.y]);
        expect(change.direction[0]).toBeLessThan(0); // anchor moved to +x, so it shines toward -x
        expect(change.direction[1]).toBeLessThan(0);
    });

    test('unknown handles and missing views give no change', () => {
        const light = { type: 'point', position: [0, 0, 0], direction: [0, -1, 0] };
        const drag = beginGizmoDrag('rotate', light, frame, [0, 0]);
        expect(updateGizmoDrag(drag, viewFor(), [10, 10]).change).toBeNull();
        expect(updateGizmoDrag(drag, null, [10, 10]).change).toBeNull();
    });
});

describe('buildGizmoLayout', () => {
    test('point light: origin at the light, three axes of the requested screen length', () => {
        const view = viewFor({ rotationX: 0.4, rotationY: 0.6 });
        const layout = buildGizmoLayout(view, { type: 'point', position: [0, 0, 0], direction: [0, -1, 0] }, frame);
        expect(layout.visible).toBe(true);
        expect(layout.origin.x).toBeCloseTo(W / 2);
        expect(layout.axes.map((a) => a.id)).toEqual(['x', 'y', 'z']);
        expect(layout.tip).toBeNull();
        const len = Math.max(...layout.axes.map((a) => Math.hypot(a.end.x - layout.origin.x, a.end.y - layout.origin.y)));
        expect(len).toBeLessThanOrEqual(DEFAULT_AXIS_PX + 1);
        expect(len).toBeGreaterThan(DEFAULT_AXIS_PX * 0.5);
    });

    test('an axis pointing at the camera is not draggable', () => {
        const layout = buildGizmoLayout(viewFor(), { type: 'point', position: [0, 0, 0], direction: [0, -1, 0] }, frame);
        expect(layout.axes.find((a) => a.id === 'z').enabled).toBe(false);
        expect(layout.axes.find((a) => a.id === 'x').enabled).toBe(true);
    });

    test('directional: anchored up-light with an arrow tip toward the scene', () => {
        const view = viewFor();
        const layout = buildGizmoLayout(view, { type: 'directional', direction: [0, -1, 0], position: [0, 0, 0] }, frame);
        const anchor = projectPoint(view, [0, SUN_DISTANCE, 0]);
        expect(layout.origin.y).toBeCloseTo(anchor.y);
        expect(layout.tip.y).toBeGreaterThan(layout.origin.y); // arrow points down the screen
    });

    test('a light off-screen or behind the camera becomes an edge marker pointing at it', () => {
        const view = viewFor();
        const right = buildGizmoLayout(view, { type: 'point', position: [50, 0, 0], direction: [0, -1, 0] }, frame);
        expect(right.offscreen.x).toBeCloseTo(W - 28);
        expect(right.offscreen.y).toBeCloseTo(H / 2);
        expect(right.offscreen.angle).toBeCloseTo(0);
        expect(right.axes).toBeUndefined();
        // Behind the eye and to its left: the projection mirrors, the marker must not.
        const behind = buildGizmoLayout(view, { type: 'point', position: [-3, 0, 9], direction: [0, -1, 0] }, frame);
        expect(behind.offscreen.x).toBeLessThan(W / 2);
    });

    test('edge markers respect per-side insets (e.g. a toolbar on top)', () => {
        const view = viewFor();
        const above = buildGizmoLayout(view, { type: 'point', position: [0, 50, 0], direction: [0, -1, 0] }, frame, { edgeInset: { top: 100 } });
        expect(above.offscreen.y).toBeCloseTo(100);
        expect(above.offscreen.angle).toBeCloseTo(-Math.PI / 2);
    });

    test('pointInView lands on screen near the scene', () => {
        const view = viewFor({ rotationY: 1.1 });
        const p = projectPoint(view, pointInView(view, frame));
        expect(p.inFront).toBe(true);
        expect(p.x).toBeGreaterThan(W / 2);
        expect(p.y).toBeLessThan(H / 2);
        expect(p.x).toBeLessThan(W);
        expect(p.y).toBeGreaterThan(0);
    });

    test('createGizmoView exposes the camera basis', () => {
        const view = viewFor();
        close(view.right, [1, 0, 0]);
        close(view.up, [0, 1, 0]);
        close(view.forward, [0, 0, -1]);
    });
});
