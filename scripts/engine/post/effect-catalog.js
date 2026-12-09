/**
 * @file Registry of shipped post-processing effects: id -> WGSL source key, with
 *       the label / params / pass count / depth requirement parsed from pragmas.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 */
import { parseEffectPragmas } from './effect-pragmas.js';
import { BLUR_WEIGHT_FLOATS, gaussianHalfWeightsInto } from './gaussian.js';

/**
 * Uniform data computed from authored params rather than authored itself. `floats`
 * is the block size after the params; `fill(block, named)` writes it from the
 * coerced param values, keyed by name. See packEffectParamsInto.
 */
const BLUR_DERIVED = Object.freeze({
    floats: BLUR_WEIGHT_FLOATS,
    fill: (block, named) => gaussianHalfWeightsInto(block, named.sigma, named.radius),
});

/**
 * Order here is the default display order. `source` is the key in shaderSources;
 * `derived` (optional) is the derived uniform block, see BLUR_DERIVED.
 */
export const SHIPPED_EFFECTS = Object.freeze([
    { id: 'blur', source: 'postBlurWgsl', fallbackLabel: 'Gaussian Blur', derived: BLUR_DERIVED },
    { id: 'dof', source: 'postDofWgsl', fallbackLabel: 'Depth of Field' },
]);

/**
 * Builds the catalog from whichever effect sources are present. An effect whose
 * pragmas fail to parse is dropped and reported through onError, never thrown, so
 * one bad shader cannot take the viewport down.
 *
 * @returns {Array<{id:string,label:string,params:Array,passes:number,requiresDepth:boolean,derived:Object|null,wgsl:string}>}
 */
export function buildEffectCatalog(shaderSources = {}, onError = () => {}) {
    const catalog = [];
    for (const entry of SHIPPED_EFFECTS) {
        const wgsl = shaderSources[entry.source];
        if (!wgsl) continue;
        try {
            const parsed = parseEffectPragmas(wgsl);
            catalog.push({
                id: entry.id,
                label: parsed.label ?? entry.fallbackLabel,
                params: parsed.params,
                passes: parsed.passes,
                requiresDepth: parsed.requiresDepth,
                derived: entry.derived ?? null,
                wgsl,
            });
        } catch (e) {
            onError(e);
        }
    }
    return catalog;
}

/** Catalog as exposed to the UI: no shader source, and params copied so callers cannot edit the chain's catalog. */
export function describeCatalog(catalog) {
    return catalog.map(({ id, label, params, passes, requiresDepth }) => ({
        id,
        label,
        params: params.map((param) => ({ ...param })),
        passes,
        requiresDepth,
    }));
}
