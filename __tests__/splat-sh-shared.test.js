import fs from 'fs';
import path from 'path';
import { withSplatSh } from '../scripts/engine/splat-helpers.js';
import { RENDER_PARAMS_SIZE, RELIGHT_PARAMS_OFFSET as INSTANCED_RELIGHT_OFFSET } from '../scripts/engine/renderers/splat-renderer.js';
import { PARAMS_SIZE, RELIGHT_PARAMS_OFFSET as TILE_RELIGHT_OFFSET } from '../scripts/engine/renderers/splat-tile-renderer.js';
import { RELIGHT_PARAMS_FLOATS } from '../scripts/engine/splat-relight.js';

const shaderDir = path.join(__dirname, '..', 'assets', 'shaders');
const read = (name) => fs.readFileSync(path.join(shaderDir, name), 'utf8');

describe('shared splat SH evaluation', () => {
  test('splat.wgsl delegates SH to splat-sh.wgsl instead of carrying its own copy', () => {
    const splat = read('splat.wgsl');
    expect(splat).not.toMatch(/fn\s+evalSh\s*\(/);
    expect(splat).toMatch(/var<storage, read> shCoeffs : array<f32>/);
    expect(read('splat-sh.wgsl')).toMatch(/fn\s+evalSh\s*\(/);
  });

  test('composed shader defines evalSh exactly once', () => {
    const composed = withSplatSh(read('splat.wgsl'), read('splat-sh.wgsl'), read('splat-relight.wgsl'));
    expect(composed.match(/fn\s+evalSh\s*\(/g)).toHaveLength(1);
  });

  test.each(['splat.wgsl', 'splat-tile-render.wgsl'])('%s composes with relight: one evalSh, one relightSplat', (name) => {
    const source = read(name);
    expect(source).toMatch(/relightSplat\(/);
    expect(source).not.toMatch(/fn\s+relightSplat\s*\(/);
    const composed = withSplatSh(source, read('splat-sh.wgsl'), read('splat-relight.wgsl'));
    expect(composed.match(/fn\s+evalSh\s*\(/g)).toHaveLength(1);
    expect(composed.match(/fn\s+relightSplat\s*\(/g)).toHaveLength(1);
  });

  // Last field of the params struct = the relight struct; its byte offset is
  // the struct size minus SplatRelight (48 bytes), which must equal the JS offset.
  test.each([
    ['splat.wgsl', 'RenderParams', INSTANCED_RELIGHT_OFFSET, RENDER_PARAMS_SIZE],
    ['splat-tile-render.wgsl', 'TileParams', TILE_RELIGHT_OFFSET, PARAMS_SIZE],
  ])('%s: relight is the last %s field at the JS offset', (name, struct, floatOffset, size) => {
    const body = read(name).match(new RegExp(`struct ${struct}\\s*\\{([^}]*)\\}`))[1];
    const fields = body.split('\n').map((l) => l.replace(/\/\/.*$/, '').trim()).filter(Boolean);
    expect(fields[fields.length - 1]).toMatch(/^relight\s*:\s*SplatRelight,?$/);
    expect(floatOffset % 4).toBe(0); // vec3-containing struct: 16-byte aligned
    expect(size).toBe(floatOffset * 4 + RELIGHT_PARAMS_FLOATS * 4);
  });

  test('the byte offsets named in the shader comments match the JS offsets', () => {
    expect(read('splat.wgsl')).toMatch(new RegExp(`offset ${INSTANCED_RELIGHT_OFFSET * 4}\\b`));
    expect(read('splat-tile-render.wgsl')).toMatch(new RegExp(`offset ${TILE_RELIGHT_OFFSET * 4}\\b`));
  });

  test('refuses to compose without the SH source', () => {
    expect(() => withSplatSh('fn main() {}', undefined, 'x')).toThrow(/splat-sh\.wgsl/);
  });

  test('refuses to compose without the relight source', () => {
    expect(() => withSplatSh('fn main() {}', 'x', undefined)).toThrow(/splat-relight\.wgsl/);
  });
});
