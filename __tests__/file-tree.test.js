import { buildTree, normalizePath } from '../ui/src/lib/fileTree.js'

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
