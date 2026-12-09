/**
 * @file Shared single-light model: one directional or point light.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 *
 * Pure (no GPU, no DOM). The hybrid-shadow light and the approximate splat
 * relight both use this one light description, so the UI edits both with the
 * same controls and the same sanitising merge:
 *
 *   type       'directional' | 'point'
 *   direction  world-space direction the light travels (directional only)
 *   position   world-space position (point only)
 *   color      linear rgb
 *   intensity  scalar multiplier on color, >= 0
 *
 * Both vectors are always kept, so switching type and back restores the
 * previous one instead of resetting it.
 */

/** Shader codes for `type` (hybrid-composite.wgsl, splat-relight.wgsl). */
export const LIGHT_TYPE = Object.freeze({ directional: 0, point: 1 });
export const LIGHT_TYPES = Object.freeze(Object.keys(LIGHT_TYPE));

export const DEFAULT_LIGHT = Object.freeze({
    type: 'directional',
    direction: Object.freeze([-0.5, -1, -0.3]),
    position: Object.freeze([2, 3, 2]),
    color: Object.freeze([1, 1, 1]),
    intensity: 1,
});

/** A fresh copy of a finite 3-vector, or of `fallback` when `value` is not one. */
export function copyVector(value, fallback) {
    if (!Array.isArray(value) || value.length !== 3 || !value.every(Number.isFinite)) {
        return [...fallback];
    }
    return [...value];
}

/** `value` as a finite non-negative number; `fallback` when not finite. */
export function nonNegative(value, fallback) {
    const numeric = Number(value);
    return Math.max(0, Number.isFinite(numeric) ? numeric : fallback);
}

/**
 * Merges a partial light into `current` and sanitises the result, so a bad
 * slider value or stale state never reaches a renderer as an exception.
 * Unknown extra fields are carried through (callers layer their own on top).
 */
export function mergeLight(current = DEFAULT_LIGHT, partial = {}) {
    const next = { ...current, ...partial };
    return {
        ...next,
        type: next.type === 'point' ? 'point' : 'directional',
        direction: copyVector(next.direction, DEFAULT_LIGHT.direction),
        position: copyVector(next.position, DEFAULT_LIGHT.position),
        color: copyVector(next.color, DEFAULT_LIGHT.color),
        intensity: nonNegative(next.intensity, DEFAULT_LIGHT.intensity),
    };
}
