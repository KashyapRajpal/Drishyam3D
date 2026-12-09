import {
  roleForLocalFile,
  editorModeForPath,
  isReadOnlyPath,
  applyFileToEngine,
  resolveApplyTarget,
  markFileDirty,
} from '../ui/src/lib/editorFiles.js'

const paths = { defaultVertPath: 'v.vert', defaultFragPath: 'f.frag', sceneScriptPath: 'scene-script.js' }
const contents = { 'v.vert': 'VERT', 'f.frag': 'FRAG', 'a.wgsl': 'WGSL', 'scene-script.js': 'JS' }
const getContent = (p) => contents[p] ?? ''

describe('editor path helpers', () => {
  test('roleForLocalFile', () => {
    expect(roleForLocalFile('a.wgsl')).toBe('wgsl')
    expect(roleForLocalFile('a.vert')).toBe('vert')
    expect(roleForLocalFile('a.frag')).toBe('frag')
    expect(roleForLocalFile('a.js')).toBe('script')
    expect(roleForLocalFile('a.txt')).toBe('script')
  })
  test('editorModeForPath / isReadOnlyPath', () => {
    expect(editorModeForPath('a.vert')).toBe('x-shader/x-vertex')
    expect(editorModeForPath('a.frag')).toBe('x-shader/x-fragment')
    expect(editorModeForPath('a.glsl')).toBe('x-shader/x-fragment')
    expect(editorModeForPath('a.wgsl')).toBe('javascript')
    expect(isReadOnlyPath('scripts/engine/x.js')).toBe(true)
    expect(isReadOnlyPath('scripts/scene-script.js')).toBe(false)
  })
})

describe('resolveApplyTarget', () => {
  test('a string path wins; anything else falls back to the active tab', () => {
    expect(resolveApplyTarget('a.wgsl', 'b.frag')).toBe('a.wgsl')
    expect(resolveApplyTarget(undefined, 'b.frag')).toBe('b.frag')
    // A click event handed straight to the handler (the Apply button bug).
    expect(resolveApplyTarget({ type: 'click', target: {} }, 'b.frag')).toBe('b.frag')
    expect(resolveApplyTarget(null, 'b.frag')).toBe('b.frag')
  })
})

describe('markFileDirty', () => {
  const files = [
    { path: 'a.js', isDirty: false },
    { path: 'b.js', isDirty: true },
  ]

  test('marks a clean file and leaves the others untouched', () => {
    const next = markFileDirty(files, 'a.js')
    expect(next).not.toBe(files)
    expect(next[0]).toEqual({ path: 'a.js', isDirty: true })
    expect(next[1]).toBe(files[1])
  })

  test('returns the same array when the file is already dirty or unknown', () => {
    expect(markFileDirty(files, 'b.js')).toBe(files)
    expect(markFileDirty(files, 'missing.js')).toBe(files)
  })
})

describe('applyFileToEngine', () => {
  const apply = (engine, targetPath) => applyFileToEngine(engine, { targetPath, getContent, ...paths })

  test('wgsl passes the file content', () => {
    const setShaders = jest.fn(() => true)
    expect(apply({ setShaders }, 'a.wgsl')).toBeNull()
    expect(setShaders).toHaveBeenCalledWith('WGSL')
  })
  test('glsl pairs the edited stage with the default other stage', () => {
    const setShaders = jest.fn(() => true)
    apply({ setShaders }, 'f.frag')
    expect(setShaders).toHaveBeenCalledWith('VERT', 'FRAG')
  })
  test('reports compile failures only when the engine has the hook', () => {
    expect(apply({ setShaders: () => false }, 'a.wgsl')).toBe('Shader compilation failed')
    expect(apply({}, 'a.wgsl')).toBeNull()
    expect(apply({ setScriptSource: () => false }, 'scene-script.js')).toBe('Script compilation failed')
  })
  test('external js is not executed; unknown types are a no-op', () => {
    expect(apply({}, 'other.js')).toMatch(/view\/edit-only/)
    expect(apply({}, 'notes.txt')).toBeUndefined()
  })
})
