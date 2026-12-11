import { buildTree, normalizePath, shaderFilesForBackend } from '../ui/src/lib/fileTree.js'

describe('shaderFilesForBackend', () => {
  const files = {
    '../../assets/shaders/default.wgsl': 1,
    '../../assets/shaders/default.vert': 2,
    '../../assets/shaders/default.frag': 3,
    '../../assets/shaders/lines.glsl': 4,
  }

  test('WebGPU lists only WGSL shaders', () => {
    expect(Object.keys(shaderFilesForBackend(files, 'webgpu'))).toEqual(['../../assets/shaders/default.wgsl'])
  })

  test('WebGL lists the GLSL-style stages', () => {
    expect(Object.keys(shaderFilesForBackend(files, 'webgl'))).toEqual([
      '../../assets/shaders/default.vert',
      '../../assets/shaders/default.frag',
      '../../assets/shaders/lines.glsl',
    ])
  })
})

describe('normalizePath', () => {
  test('strips the leading ../../ from glob keys', () => {
    expect(normalizePath('../../assets/shaders/a.wgsl')).toBe('assets/shaders/a.wgsl')
    expect(normalizePath('local/x.js')).toBe('local/x.js')
  })
})

describe('buildTree', () => {
  const files = {
    '../../assets/shaders/default.wgsl': 1,
    '../../assets/shaders/post/blur.wgsl': 2,
  }

  test('nests folders under the base dir and keeps the original key as file path', () => {
    const root = buildTree(files, 'assets/shaders/')
    expect(root).toMatchObject({ type: 'folder', name: 'assets/shaders/', path: 'assets/shaders/' })
    expect(root.children.map((c) => [c.type, c.name])).toEqual([['file', 'default.wgsl'], ['folder', 'post']])
    expect(root.children[0].path).toBe('../../assets/shaders/default.wgsl')
    const post = root.children[1]
    expect(post.path).toBe('assets/shaders//post')
    expect(post.children[0]).toMatchObject({ type: 'file', name: 'blur.wgsl', path: '../../assets/shaders/post/blur.wgsl' })
  })

  test('empty input yields an empty root', () => {
    expect(buildTree({}, 'x/').children).toEqual([])
  })
})
