export function normalizePath(p) {
  return p.replace(/^\.\.\/\.\.\//, '')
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
