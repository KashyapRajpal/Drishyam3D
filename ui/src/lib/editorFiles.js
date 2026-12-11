// Pure helpers for the code editor's file handling (no React, no Vite imports).

/** Editor role of a file opened from disk; anything unrecognised is a script. */
export function roleForLocalFile(name) {
  if (name.endsWith('.wgsl')) return 'wgsl'
  if (name.endsWith('.vert')) return 'vert'
  if (name.endsWith('.frag')) return 'frag'
  return 'script'
}

export function editorModeForPath(path) {
  if (path.endsWith('.vert')) return 'x-shader/x-vertex'
  if (path.endsWith('.frag')) return 'x-shader/x-fragment'
  if (path.endsWith('.glsl')) return 'x-shader/x-fragment'
  return 'javascript'
}

export function isReadOnlyPath(path) {
  return path.includes('/engine/')
}

/** Apply target: the caller's path when it is a string (an event object is not), else the active tab. */
export function resolveApplyTarget(targetArg, activeTabPath) {
  return typeof targetArg === 'string' ? targetArg : activeTabPath
}

/** Marks a file dirty. Returns `files` itself when nothing changes, so typing does not re-render the tabs. */
export function markFileDirty(files, path) {
  if (!files.some((f) => f.path === path && !f.isDirty)) return files
  return files.map((f) => (f.path === path ? { ...f, isDirty: true } : f))
}

/**
 * Pushes one edited file into the running engine.
 * Returns undefined when the file type has no engine hook (nothing to report),
 * otherwise null on success or the error message to show.
 */
export function applyFileToEngine(engine, { targetPath, getContent, defaultVertPath, defaultFragPath, sceneScriptPath }) {
  if (targetPath.endsWith('.wgsl')) {
    const ok = engine.setShaders?.(getContent(targetPath))
    return !ok && engine.setShaders ? 'Shader compilation failed' : null
  }
  if (targetPath.endsWith('.vert') || targetPath.endsWith('.frag')) {
    const vertCode = targetPath.endsWith('.vert') ? getContent(targetPath) : getContent(defaultVertPath)
    const fragCode = targetPath.endsWith('.frag') ? getContent(targetPath) : getContent(defaultFragPath)
    const ok = engine.setShaders?.(vertCode, fragCode)
    return !ok && engine.setShaders ? 'Shader compilation failed' : null
  }
  if (targetPath.endsWith('.js')) {
    if (targetPath === sceneScriptPath) {
      const ok = engine.setScriptSource?.(getContent(targetPath))
      return !ok && engine.setScriptSource ? 'Script compilation failed' : null
    }
    return 'External JavaScript files are view/edit-only and not executed for security.'
  }
  return undefined
}
