/**
 * @file Registry of shipped post-processing effects: id -> WGSL source key, with
 *       the label / params / pass count / depth requirement parsed from pragmas.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 */
import { parseEffectPragmas } from './effect-pragmas.js';

/** Order here is the default display order. `source` is the key in shaderSources. */
export const SHIPPED_EFFECTS = Object.freeze([
    { id: 'blur', source: 'postBlurWgsl', fallbackLabel: 'Gaussian Blur' },
    { id: 'dof', source: 'postDofWgsl', fallbackLabel: 'Depth of Field' },
]);

/**
 * Builds the catalog from whichever effect sources are present. An effect whose
 * pragmas fail to parse is dropped and reported through onError, never thrown, so
 * one bad shader cannot take the viewport down.
 *
 * @returns {Array<{id:string,label:string,params:Array,passes:number,requiresDepth:boolean,wgsl:string}>}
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
