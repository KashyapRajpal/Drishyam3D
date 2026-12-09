import fs from 'fs';
import path from 'path';
import { composeWgsl } from '../scripts/engine/webgpu-helpers.js';
import { parseEffectPragmas, parseWgslParamsStruct } from '../scripts/engine/post/effect-pragmas.js';

const shaderDir = path.join(__dirname, '..', 'assets', 'shaders');
const read = (name) => fs.readFileSync(path.join(shaderDir, name), 'utf8');
const fullscreen = read('fullscreen-triangle.wgsl');
const users = ['blit.wgsl', 'post-blur.wgsl', 'post-dof.wgsl'];
const VS = /fn\s+vs_main\s*\(/g;

describe('shared fullscreen-triangle vertex stage', () => {
  test('only the shared snippet defines vs_main', () => {
    expect(fullscreen.match(VS)).toHaveLength(1);
    for (const name of users) expect(read(name)).not.toMatch(VS);
  });

  test.each(users)('%s composes to exactly one vs_main', (name) => {
    expect(composeWgsl(read(name), fullscreen).match(VS)).toHaveLength(1);
  });

  test('pragma parsing and the Params struct are identical composed and uncomposed', () => {
    for (const name of ['post-blur.wgsl', 'post-dof.wgsl']) {
      const raw = read(name);
      const composed = composeWgsl(raw, fullscreen);
      expect(parseEffectPragmas(composed)).toEqual(parseEffectPragmas(raw));
      expect(parseWgslParamsStruct(composed)).toEqual(parseWgslParamsStruct(raw));
    }
  });

  test('composeWgsl refuses a missing snippet', () => {
    expect(() => composeWgsl('fn f() {}', undefined)).toThrow(/missing/);
  });
});
