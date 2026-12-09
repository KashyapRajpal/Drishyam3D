import fs from 'fs';
import path from 'path';
import { withSplatSh } from '../scripts/engine/splat-helpers.js';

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
    const composed = withSplatSh(read('splat.wgsl'), read('splat-sh.wgsl'));
    expect(composed.match(/fn\s+evalSh\s*\(/g)).toHaveLength(1);
  });

  test('refuses to compose without the SH source', () => {
    expect(() => withSplatSh('fn main() {}', undefined)).toThrow(/splat-sh\.wgsl/);
  });
});
