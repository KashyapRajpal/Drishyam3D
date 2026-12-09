export function normalizePath(p) {
  return p.replace(/^\.\.\/\.\.\//, '')
}

/** Shader files the active backend can load: WGSL for WebGPU, GLSL-style stages otherwise. */
export function shaderFilesForBackend(files, backend) {
  return Object.fromEntries(
    Object.entries(files).filter(([path]) => {
      if (backend === 'webgpu') return path.endsWith('.wgsl')
      return path.endsWith('.vert') || path.endsWith('.frag') || path.endsWith('.glsl')
    }),
  )
}

export function buildTree(files, baseDir) {
  const root = { type: 'folder', name: baseDir, path: baseDir, children: [] }

  function addNode(current, parts, fullPath) {
    if (parts.length === 0) return
    const [head, ...tail] = parts
    let child = current.children.find((c) => c.name === head)
    if (!child) {
      child = { type: tail.length ? 'folder' : 'file', name: head, path: tail.length ? `${current.path}/${head}` : fullPath, children: [] }
      current.children.push(child)
    }
    if (tail.length) addNode(child, tail, fullPath)
  }

  Object.keys(files).forEach((filePath) => {
    const normalized = normalizePath(filePath)
    const rel = normalized.startsWith(baseDir) ? normalized.slice(baseDir.length) : normalized
    const parts = rel.split('/').filter(Boolean)
    addNode(root, parts, filePath)
  })

  return root
}
