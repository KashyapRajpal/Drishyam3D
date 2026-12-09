/**
 * @file Parses the `//!` authoring pragmas of a post-processing effect shader
 *       and packs live parameter values into its uniform buffer.
 * @copyright 2026 Kashyap Rajpal
 * @license MIT
 *
 * Syntax (one pragma per line, anywhere in the WGSL file):
 *
 *     //! effect Gaussian Blur
 *     //! passes 2
 *     //! requires depth
 *     //! param radius int   4   0 32
 *     //! param sigma  float 2.0 0.0 16.0 0.1
 *
 * `param <name> <float|int|bool> <default> [min] [max] [step]`. The pragma order
 * IS the uniform layout: the shader's `struct Params` lists the same names in the
 * same order after the fixed header (see EFFECT_HEADER_FIELDS), which a test
 * enforces for every shipped effect.
 */

export const PARAM_TYPES = Object.freeze(['float', 'int', 'bool']);

/**
 * Fixed leading fields of every effect's `struct Params`, each a vec4<f32>.
 *   texel = (1/width, 1/height, passDirX, passDirY)
 *   clip  = (near, far, width, height)
 * Authored params follow as plain f32 fields. A derived block (see `derived` in
 * effect-catalog.js) follows them, starting on a 16-byte boundary, as one WGSL
 * `array<vec4<f32>, N>` field.
 */
export const EFFECT_HEADER_FIELDS = Object.freeze(['texel', 'clip']);
export const EFFECT_HEADER_FLOATS = EFFECT_HEADER_FIELDS.length * 4;

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED = new Set(EFFECT_HEADER_FIELDS);

function fail(line, message) {
    throw new Error(`Effect pragma error on line ${line}: ${message}`);
}

function parseNumber(token, line, what) {
    const value = Number(token);
    if (token === undefined || token === '' || !Number.isFinite(value)) {
        fail(line, `${what} must be a number, got "${token}"`);
    }
    return value;
}

/**
 * @param {string} wgslSource
 * @returns {{ label: string|null, passes: number, requiresDepth: boolean,
 *             params: Array<{name:string,type:string,default:number,min:number,max:number,step:number}> }}
 */
export function parseEffectPragmas(wgslSource) {
    const result = { label: null, passes: 1, requiresDepth: false, params: [] };
    const seen = new Set();
    const lines = String(wgslSource ?? '').split(/\r?\n/);

    lines.forEach((raw, index) => {
        const lineNo = index + 1;
        const match = /^\s*\/\/!\s*(.*?)\s*$/.exec(raw);
        if (!match) return;
        const body = match[1];
        const [keyword, ...rest] = body.split(/\s+/);

        if (keyword === 'effect') {
            if (!rest.length) fail(lineNo, 'effect needs a label');
            result.label = rest.join(' ');
        } else if (keyword === 'passes') {
            const n = parseNumber(rest[0], lineNo, 'passes');
            if (!Number.isInteger(n) || n < 1 || n > 8) fail(lineNo, 'passes must be an integer from 1 to 8');
            result.passes = n;
        } else if (keyword === 'requires') {
            if (rest[0] !== 'depth') fail(lineNo, `unknown requirement "${rest[0]}"`);
            result.requiresDepth = true;
        } else if (keyword === 'param') {
            const [name, type, defRaw, minRaw, maxRaw, stepRaw] = rest;
            if (!name || !IDENT.test(name)) fail(lineNo, `invalid param name "${name}"`);
            if (RESERVED.has(name)) fail(lineNo, `param name "${name}" is reserved`);
            if (seen.has(name)) fail(lineNo, `duplicate param "${name}"`);
            if (!PARAM_TYPES.includes(type)) fail(lineNo, `unknown param type "${type}" (expected ${PARAM_TYPES.join(', ')})`);
            seen.add(name);

            let min, max, def;
            if (type === 'bool') {
                def = parseNumber(defRaw, lineNo, 'default');
                if (def !== 0 && def !== 1) fail(lineNo, 'bool default must be 0 or 1');
                min = 0; max = 1;
            } else {
                def = parseNumber(defRaw, lineNo, 'default');
                min = minRaw === undefined ? 0 : parseNumber(minRaw, lineNo, 'min');
                max = maxRaw === undefined ? Math.max(1, def) : parseNumber(maxRaw, lineNo, 'max');
                if (min > max) fail(lineNo, `min (${min}) is greater than max (${max})`);
                if (type === 'int') {
                    for (const v of [def, min, max]) {
                        if (!Number.isInteger(v)) fail(lineNo, 'int param values must be integers');
                    }
                }
            }
            let step = type === 'float' ? (max - min) / 100 : 1;
            if (stepRaw !== undefined) {
                step = parseNumber(stepRaw, lineNo, 'step');
                if (step <= 0) fail(lineNo, 'step must be positive');
            }
            result.params.push({ name, type, default: Math.min(max, Math.max(min, def)), min, max, step });
        } else {
            fail(lineNo, `unknown pragma "${keyword}"`);
        }
    });
    return result;
}

/** Clamps (and rounds, for int/bool) a user value into its param's range. */
export function coerceParamValue(param, value) {
    let v = Number(value);
    if (!Number.isFinite(v)) v = param.default;
    if (param.type === 'bool') return v ? 1 : 0;
    if (param.type === 'int') v = Math.round(v);
    return Math.min(param.max, Math.max(param.min, v));
}

/**
 * Padded float count of an effect's uniform block: header + params (a 16-byte
 * multiple), then `derivedFloats` (a multiple of 4) for a derived block.
 */
export function effectUniformFloats(params, derivedFloats = 0) {
    return Math.ceil((EFFECT_HEADER_FLOATS + params.length) / 4) * 4 + derivedFloats;
}

/**
 * Packs header + params into `out` without allocating, zeroing the padding first.
 * The renderer packs into a per-pass scratch array; writeBuffer copies it, so the
 * scratch can be reused on the next write.
 *
 * @param {Float32Array} out  length from effectUniformFloats(params)
 * @param {Array} params  parsed params (pragma order)
 * @param {Object} values name -> value; missing names use the default
 * @param {{texelX?:number,texelY?:number,dirX?:number,dirY?:number,near?:number,far?:number,width?:number,height?:number}} [header]
 * @param {{floats:number, fill:(block:Float32Array, named:Object)=>void}|null} [derived]
 *        fills the block after the params from the coerced values, keyed by name
 * @returns {Float32Array} `out`
 */
export function packEffectParamsInto(out, params, values = {}, header = {}, derived = null) {
    out.fill(0);
    out[0] = header.texelX ?? 0;
    out[1] = header.texelY ?? 0;
    out[2] = header.dirX ?? 1;
    out[3] = header.dirY ?? 0;
    out[4] = header.near ?? 0.1;
    out[5] = header.far ?? 100;
    out[6] = header.width ?? 0;
    out[7] = header.height ?? 0;
    const named = derived ? {} : null;
    params.forEach((param, i) => {
        const value = coerceParamValue(param, values?.[param.name] ?? param.default);
        out[EFFECT_HEADER_FLOATS + i] = value;
        if (named) named[param.name] = value;
    });
    if (derived) {
        const start = effectUniformFloats(params);
        derived.fill(out.subarray(start, start + derived.floats), named);
    }
    return out;
}

/**
 * Packs header + params into the effect's uniform block.
 *
 * Every param, including int and bool, is stored as f32: one all-f32 WGSL struct
 * keeps the JS and WGSL layouts trivially in sync (no mixed-type alignment) and
 * the shader casts with i32()/ >0.5 where it needs the integer.
 *
 * @param {Array} params  parsed params (pragma order)
 * @param {Object} values name -> value; missing names use the default
 * @param {{texelX?:number,texelY?:number,dirX?:number,dirY?:number,near?:number,far?:number,width?:number,height?:number}} [header]
 * @param {{floats:number, fill:Function}|null} [derived] see packEffectParamsInto
 * @returns {Float32Array} length padded to a multiple of 4 floats (16 bytes)
 */
export function packEffectParams(params, values = {}, header = {}, derived = null) {
    const floats = effectUniformFloats(params, derived?.floats);
    return packEffectParamsInto(new Float32Array(floats), params, values, header, derived);
}

/** Reads `struct Params { ... }` fields ({ name, type }) in declaration order, or null. */
export function parseWgslParamsStruct(wgslSource) {
    const match = /struct\s+Params\s*\{([^}]*)\}/.exec(wgslSource);
    if (!match) return null;
    return match[1]
        .replace(/\/\/[^\n]*/g, '')
        .split(',')
        .map((field) => field.trim())
        .filter(Boolean)
        .map((field) => {
            const [name, type] = field.split(':').map((part) => part.trim());
            return { name, type };
        });
}
