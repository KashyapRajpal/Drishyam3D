/**
 * @file Pure maths for the viewport light gizmo: world→screen projection,
 *       screen→world rays, and the handle-drag mappings.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 *
 * No DOM, no GPU. Everything is driven by the engine's own view and projection
 * matrices of the last rendered frame (webgpu-scene getViewState()), so the
 * overlay lines up with the image without re-deriving the camera.
 *
 * Screen space is canvas pixels: x right, y down, origin top-left.
 *
 * Handles (one light, see light-model.js):
 *   point        'x' | 'y' | 'z'  move `position` along that world axis
 *                'free'           move `position` in the camera-facing plane
 *   directional  'rotate'         drag the sun on a sphere around the scene centre
 *                'rotate-tip'     the same, on the arrow tip's smaller sphere
 *                'x' | 'y' | 'z'  move the sun's anchor along an axis; the
 *                                 direction re-aims from it to the scene centre
 *
 * The directional light has no position, so its sun is drawn up-light of the
 * scene: anchor = center − normalize(direction) × radius × SUN_DISTANCE.
 */

import { DEFAULT_LIGHT } from './light-model.js';
import { invertMatrix, multiplyMatrices, transformDirection, transformPoint } from './matrix.js';

export const GIZMO_AXES = Object.freeze([
    Object.freeze({ id: 'x', vector: Object.freeze([1, 0, 0]) }),
    Object.freeze({ id: 'y', vector: Object.freeze([0, 1, 0]) }),
    Object.freeze({ id: 'z', vector: Object.freeze([0, 0, 1]) }),
]);

/** Screen length of a full (unforeshortened) axis arrow, px. */
export const DEFAULT_AXIS_PX = 72;
/**
 * Sun distance from the scene centre, as a fraction of the bounds radius. Below
 * 1: the camera frames the radius to nearly the full viewport height (zoom =
 * 2.5 × radius, 45° FOV), so a sun at the full radius sat on the screen edge,
 * under the View-mode toolbar.
 */
export const SUN_DISTANCE = 0.75;
/** The directional arrow runs this fraction of the scene radius from the sun toward the centre. */
export const DIRECTION_ARROW_FRACTION = 0.45;
/** Default px an off-screen marker keeps from the viewport edge. */
export const DEFAULT_EDGE_INSET = 28;
/** An axis shorter than this fraction of DEFAULT_AXIS_PX points at the camera; it is not draggable. */
export const MIN_AXIS_FRACTION = 0.2;

const EPS = 1e-9;

const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const length = (a) => Math.hypot(a[0], a[1], a[2]);

/** Unit copy of `v`; `fallback` (normalised) when `v` has no length. */
export function normalize(v, fallback = DEFAULT_LIGHT.direction) {
    const len = length(v);
    if (len > EPS) return scale(v, 1 / len);
    const fallbackLen = length(fallback);
    return fallbackLen > EPS ? scale(fallback, 1 / fallbackLen) : [0, -1, 0];
}

/** Rounds every component to `digits` decimals, so UI readouts stay tidy. */
export function roundVector(v, digits = 3) {
    const f = 10 ** digits;
    return v.map((c) => Math.round(c * f) / f + 0); // + 0 turns -0 into 0
}

/**
 * Precomputes what every other call needs from one frame's view state.
 * @param {{ viewMatrix: ArrayLike<number>, projectionMatrix: ArrayLike<number>, width: number, height: number }} viewState
 * @returns {object|null} null when the state is missing or degenerate
 */
export function createGizmoView(viewState) {
    if (!viewState?.viewMatrix || !viewState?.projectionMatrix) return null;
    const { viewMatrix, projectionMatrix, width, height } = viewState;
    if (!(width > 0) || !(height > 0)) return null;
    const viewProj = multiplyMatrices(projectionMatrix, viewMatrix);
    const invViewProj = invertMatrix(viewProj);
    const invView = invertMatrix(viewMatrix);
    if (!invViewProj || !invView) return null;
    return {
        viewMatrix, projectionMatrix, width, height, viewProj, invViewProj,
        eye: transformPoint(invView, [0, 0, 0]),
        forward: normalize(transformDirection(invView, [0, 0, -1]), [0, 0, -1]),
        right: normalize(transformDirection(invView, [1, 0, 0]), [1, 0, 0]),
        up: normalize(transformDirection(invView, [0, 1, 0]), [0, 1, 0]),
    };
}

/** Screen position of a world point; `inFront` is false at or behind the eye. */
export function projectPoint(view, point) {
    const viewZ = transformPoint(view.viewMatrix, point)[2];
    const ndc = transformPoint(view.viewProj, point);
    return {
        x: (ndc[0] + 1) * 0.5 * view.width,
        y: (1 - ndc[1]) * 0.5 * view.height,
        inFront: viewZ < -EPS,
    };
}

/** World-space ray from the eye through screen pixel (x, y). */
export function screenRay(view, x, y) {
    const ndcX = (x / view.width) * 2 - 1;
    const ndcY = 1 - (y / view.height) * 2;
    const onRay = transformPoint(view.invViewProj, [ndcX, ndcY, 0.5]);
    return { origin: view.eye, direction: normalize(sub(onRay, view.eye), view.forward) };
}

/** World units covered by one screen pixel at `point`'s depth. */
export function worldUnitsPerPixel(view, point) {
    const depth = Math.max(EPS, -transformPoint(view.viewMatrix, point)[2]);
    return (2 * depth) / (view.height * view.projectionMatrix[5]);
}

/**
 * Parameter s of the point origin + axis·s closest to `ray` (axis need not be
 * unit). Null when the line is parallel to the ray.
 */
export function closestLineParameter(ray, origin, axis) {
    const w0 = sub(origin, ray.origin);
    const a = dot(axis, axis);
    const b = dot(axis, ray.direction);
    const c = dot(ray.direction, ray.direction);
    const d = dot(axis, w0);
    const e = dot(ray.direction, w0);
    const denom = a * c - b * b;
    if (Math.abs(denom) < EPS) return null;
    return (b * e - c * d) / denom;
}

/** Signed distance to move along unit `axis` so the point follows the pointer from startPx to px. */
export function axisDragDelta(view, origin, axis, startPx, px) {
    const s0 = closestLineParameter(screenRay(view, startPx[0], startPx[1]), origin, axis);
    const s1 = closestLineParameter(screenRay(view, px[0], px[1]), origin, axis);
    return s0 === null || s1 === null ? 0 : s1 - s0;
}

function intersectPlane(ray, point, normal) {
    const denom = dot(ray.direction, normal);
    if (Math.abs(denom) < EPS) return null;
    const t = dot(sub(point, ray.origin), normal) / denom;
    return t > 0 ? add(ray.origin, scale(ray.direction, t)) : null;
}

/** World offset that keeps `origin` under the pointer, moving in the plane facing the camera. */
export function viewPlaneDragDelta(view, origin, startPx, px) {
    const p0 = intersectPlane(screenRay(view, startPx[0], startPx[1]), origin, view.forward);
    const p1 = intersectPlane(screenRay(view, px[0], px[1]), origin, view.forward);
    return p0 && p1 ? sub(p1, p0) : [0, 0, 0];
}

/** Ray/sphere hits as ray parameters [near, far], or null on a miss. */
export function intersectRaySphere(ray, center, radius) {
    const oc = sub(ray.origin, center);
    const b = dot(oc, ray.direction);
    const c = dot(oc, oc) - radius * radius;
    const disc = b * b - c;
    if (disc < 0) return null;
    const root = Math.sqrt(disc);
    return [-b - root, -b + root];
}

/**
 * Point on the sphere under the pointer. Of the two hits, the one nearer
 * `previous` wins, so a drag stays on the side it started on; a pointer off
 * the sphere maps to its silhouette.
 */
export function sphereDragPoint(view, center, radius, px, previous) {
    const ray = screenRay(view, px[0], px[1]);
    const hits = intersectRaySphere(ray, center, radius);
    if (hits) {
        const candidates = hits.filter((t) => t > 0).map((t) => add(ray.origin, scale(ray.direction, t)));
        if (candidates.length === 1 || (candidates.length && !previous)) return candidates[0];
        if (candidates.length === 2) {
            const [a, b] = candidates;
            return length(sub(a, previous)) <= length(sub(b, previous)) ? a : b;
        }
    }
    const t = Math.max(0, dot(sub(center, ray.origin), ray.direction));
    const closest = add(ray.origin, scale(ray.direction, t));
    return add(center, scale(normalize(sub(closest, center), view.forward), radius));
}

/** Rotates `v` by the shortest-arc rotation taking direction `from` to direction `to`. */
export function rotateByArc(v, from, to) {
    const a = normalize(from), b = normalize(to);
    const axis = cross(a, b);
    const sin = length(axis);
    const cos = dot(a, b);
    if (sin < 1e-7) {
        if (cos > 0) return [...v];
        // Antipodal: half-turn about any axis perpendicular to `a`.
        const helper = Math.abs(a[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
        const k = normalize(cross(a, helper));
        return sub(scale(k, 2 * dot(k, v)), v);
    }
    const k = scale(axis, 1 / sin);
    return add(add(scale(v, cos), scale(cross(k, v), sin)), scale(k, dot(k, v) * (1 - cos)));
}

/** Where the directional sun sits: up-light of the scene, `radius` from its centre. */
export function directionalAnchor(direction, center, radius) {
    return sub(center, scale(normalize(direction), radius));
}

/** Direction a light at `anchor` shines to reach `center`. */
export function directionFromAnchor(anchor, center, fallback) {
    return normalize(sub(center, anchor), fallback);
}

/**
 * Where to pin an off-screen marker: the inset viewport border, along the line
 * from the screen centre toward the point (mirrored when it is behind the eye,
 * where the projection flips). `angle` (radians, screen space) points at it.
 * @param {number|{top?:number,right?:number,bottom?:number,left?:number}} inset
 *   px kept clear of each edge (e.g. under a toolbar)
 */
export function edgeMarker(view, point, inset = DEFAULT_EDGE_INSET) {
    const pad = typeof inset === 'number'
        ? { top: inset, right: inset, bottom: inset, left: inset }
        : { top: DEFAULT_EDGE_INSET, right: DEFAULT_EDGE_INSET, bottom: DEFAULT_EDGE_INSET, left: DEFAULT_EDGE_INSET, ...inset };
    const p = projectPoint(view, point);
    const cx = view.width / 2, cy = view.height / 2;
    let dx = p.x - cx, dy = p.y - cy;
    if (!p.inFront) { dx = -dx; dy = -dy; }
    if (Math.hypot(dx, dy) < EPS) dy = -1;
    const hx = Math.max(1, dx > 0 ? view.width - pad.right - cx : cx - pad.left);
    const hy = Math.max(1, dy > 0 ? view.height - pad.bottom - cy : cy - pad.top);
    const t = Math.min(hx / Math.max(EPS, Math.abs(dx)), hy / Math.max(EPS, Math.abs(dy)));
    return { x: cx + dx * t, y: cy + dy * t, angle: Math.atan2(dy, dx) };
}

/** A spot inside the current view, up-right of the scene centre, to bring a point light to. */
export function pointInView(view, frame) {
    const offset = add(scale(view.right, 0.5), scale(view.up, 0.5));
    return roundVector(add(frame.center, scale(offset, frame.radius)));
}

/** World point the gizmo is drawn at, and (directional) the arrow tip. */
export function gizmoWorldPoints(light, frame) {
    if (light.type === 'point') return { origin: [...light.position], tip: null };
    const dir = normalize(light.direction);
    const origin = directionalAnchor(dir, frame.center, frame.radius * SUN_DISTANCE);
    return { origin, tip: add(origin, scale(dir, frame.radius * DIRECTION_ARROW_FRACTION)) };
}

/**
 * Screen-space geometry of the whole gizmo for one frame.
 * @param {object} view  from createGizmoView
 * @param {{type:string, direction:number[], position:number[]}} light
 * @param {{center:number[], radius:number}} frame  scene centre/radius (directional anchor)
 * @param {{ axisPx?: number, edgeInset?: number|object }} [options]  see edgeMarker for edgeInset
 * @returns {{ visible: false } | {
 *   visible: true, type: string, offscreen: {x:number,y:number,angle:number} } | {
 *   visible: true, type: string, origin: {x:number,y:number},
 *   axes: Array<{ id: string, end: {x:number,y:number}, enabled: boolean }>,
 *   tip: {x:number,y:number}|null,
 * }}
 */
export function buildGizmoLayout(view, light, frame, { axisPx = DEFAULT_AXIS_PX, edgeInset = DEFAULT_EDGE_INSET } = {}) {
    if (!view || !light) return { visible: false };
    const world = gizmoWorldPoints(light, frame);
    const origin = projectPoint(view, world.origin);
    const onScreen = origin.inFront
        && origin.x >= 0 && origin.x <= view.width && origin.y >= 0 && origin.y <= view.height;
    if (!onScreen) return { visible: true, type: light.type, offscreen: edgeMarker(view, world.origin, edgeInset) };

    const axisWorld = axisPx * worldUnitsPerPixel(view, world.origin);
    const axes = GIZMO_AXES.map(({ id, vector }) => {
        const end = projectPoint(view, add(world.origin, scale(vector, axisWorld)));
        const screenLength = Math.hypot(end.x - origin.x, end.y - origin.y);
        return { id, end: { x: end.x, y: end.y }, enabled: end.inFront && screenLength >= axisPx * MIN_AXIS_FRACTION };
    });

    let tip = null;
    if (world.tip) {
        const projected = projectPoint(view, world.tip);
        if (projected.inFront) tip = { x: projected.x, y: projected.y };
    }
    return { visible: true, type: light.type, origin: { x: origin.x, y: origin.y }, axes, tip };
}

/**
 * Starts a handle drag. Captures the light and scene frame at pointer-down so
 * every later move is computed from the same start (no drift).
 */
export function beginGizmoDrag(handle, light, frame, startPx) {
    return { handle, light, frame, startPx: [...startPx], lastHit: null };
}

function axisVector(handle) {
    return GIZMO_AXES.find((axis) => axis.id === handle)?.vector ?? null;
}

/**
 * Maps the pointer at `px` to a light change for an active drag.
 * @returns {{ change: object|null, drag: object }} `change` is a partial
 *   light (`{ position }` or `{ direction }`) for mergeLight / onChange, or null
 *   when the pointer gives no usable answer; `drag` is the updated drag state.
 */
export function updateGizmoDrag(drag, view, px) {
    if (!view) return { change: null, drag };
    const { handle, light, frame, startPx } = drag;
    const axis = axisVector(handle);

    if (light.type === 'point') {
        const start = light.position;
        if (axis) {
            const delta = axisDragDelta(view, start, axis, startPx, px);
            return { change: { position: roundVector(add(start, scale(axis, delta))) }, drag };
        }
        if (handle === 'free') {
            return { change: { position: roundVector(add(start, viewPlaneDragDelta(view, start, startPx, px))) }, drag };
        }
        return { change: null, drag };
    }

    const dir0 = normalize(light.direction);
    if (axis) {
        const anchor = directionalAnchor(dir0, frame.center, frame.radius * SUN_DISTANCE);
        const delta = axisDragDelta(view, anchor, axis, startPx, px);
        const moved = add(anchor, scale(axis, delta));
        return { change: { direction: roundVector(directionFromAnchor(moved, frame.center, dir0)) }, drag };
    }
    if (handle === 'rotate' || handle === 'rotate-tip') {
        const radius = frame.radius * (handle === 'rotate' ? SUN_DISTANCE : SUN_DISTANCE - DIRECTION_ARROW_FRACTION);
        const handlePoint = directionalAnchor(dir0, frame.center, radius);
        const startHit = drag.startHit ?? sphereDragPoint(view, frame.center, radius, startPx, handlePoint);
        const hit = sphereDragPoint(view, frame.center, radius, px, drag.lastHit ?? startHit);
        const direction = rotateByArc(dir0, sub(startHit, frame.center), sub(hit, frame.center));
        return { change: { direction: roundVector(normalize(direction, dir0)) }, drag: { ...drag, startHit, lastHit: hit } };
    }
    return { change: null, drag };
}
