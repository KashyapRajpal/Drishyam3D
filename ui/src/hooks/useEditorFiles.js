import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { openTextFile, saveTextFile } from '../lib/fileAccess.js'
import {
  roleForLocalFile,
  editorModeForPath,
  isReadOnlyPath,
  applyFileToEngine,
  resolveApplyTarget,
  markFileDirty,
} from '../lib/editorFiles.js'
import { createDebouncer } from '../lib/debounce.js'
import {
  sceneScriptPath,
  defaultVertPath,
  defaultFragPath,
  editableDefaults,
  fileContentMap,
  initialOpenFiles,
} from '../bundledSources.js'

// Auto Apply compiles once typing pauses, not on every keystroke.
const AUTO_APPLY_DELAY_MS = 350

/** Code editor state: tabs, contents, load/save/apply, and the editor shortcuts. */
export function useEditorFiles({ engineRef, setError, setUiMode, setShowEditorPanel, setIsCommandPaletteOpen }) {
  const [openFiles, setOpenFiles] = useState(initialOpenFiles)
  const [activeTabPath, setActiveTabPath] = useState(sceneScriptPath || '')
  const [autoRefresh, setAutoRefresh] = useState(false)
  const [fileContents, setFileContents] = useState(() => ({ ...editableDefaults }))
  const [expandedFolders, setExpandedFolders] = useState({})

  // Callbacks read the latest contents through refs so their identity stays stable:
  // the explorer's rows are memoised on them and must not re-render per keystroke.
  const fileContentsRef = useRef(fileContents)
  fileContentsRef.current = fileContents
  const applyLatestRef = useRef(null)
  applyLatestRef.current = handleApply

  // The debounced call carries only the path: handleApply reads the latest contents when it runs.
  const autoApply = useMemo(
    () => createDebouncer((path) => applyLatestRef.current?.(path), AUTO_APPLY_DELAY_MS),
    [],
  )
  useEffect(() => () => autoApply.cancel(), [autoApply])

  const loadFileContent = useCallback(async (path) => {
    if (!path) return ''
    const cached = fileContentsRef.current[path]
    if (cached !== undefined) return cached
    if (path.startsWith('local/')) return ''
    const fileLoader = fileContentMap[path]
    if (!fileLoader) return ''
    if (typeof fileLoader === 'string') {
      setFileContents((prev) => ({ ...prev, [path]: fileLoader }))
      return fileLoader
    }
    if (typeof fileLoader === 'function') {
      try {
        const content = await fileLoader()
        setFileContents((prev) => ({ ...prev, [path]: content }))
        return content
      } catch (err) {
        console.error('Failed to load file content:', path, err)
      }
    }
    return ''
  }, [])

  useEffect(() => {
    if (activeTabPath && fileContents[activeTabPath] === undefined) {
      loadFileContent(activeTabPath)
    }
  }, [activeTabPath, fileContents, loadFileContent])

  const handleOpenLocalFile = useCallback(async () => {
    try {
      const result = await openTextFile()
      if (!result) return
      const { name, text, handle } = result
      const path = `local/${name}`

      // Update file content state immediately
      setFileContents((prev) => ({ ...prev, [path]: text }))

      const role = roleForLocalFile(name)
      setOpenFiles((prev) => {
        const filtered = prev.filter((f) => f.path !== path)
        return [...filtered, { path, name, role, isDirty: false, handle }]
      })

      // Switch to Studio Edit Mode so the editor is visible and active
      setUiMode('edit')
      setShowEditorPanel(true)
      setActiveTabPath(path)
      setError(null)
    } catch (err) {
      setError(`Open File Error: ${err?.message || String(err)}`)
    }
  }, [setUiMode, setShowEditorPanel, setError])

  async function handleSaveActiveFile() {
    const activeFile = openFiles.find((f) => f.path === activeTabPath)
    if (!activeFile) return
    const content = fileContents[activeTabPath] ?? ''
    try {
      const handle = await saveTextFile(activeFile.handle, content, activeFile.name)
      setOpenFiles((prev) =>
        prev.map((f) => (f.path === activeTabPath ? { ...f, handle: handle || f.handle, isDirty: false } : f))
      )
    } catch (err) {
      setError(`Save File Error: ${err?.message || String(err)}`)
    }
  }

  function handleFileContentChange(path, val) {
    setFileContents((prev) => ({ ...prev, [path]: val }))
    setOpenFiles((prev) => markFileDirty(prev, path))
    if (autoRefresh) {
      // A queued apply for another file runs now, so that file's last edit is not dropped.
      if (autoApply.pending()?.[0] !== path) autoApply.flush()
      autoApply.call(path)
    }
  }

  function handleApply(targetArg) {
    const targetPath = resolveApplyTarget(targetArg, activeTabPath)
    // Read-only engine files are not applied; nothing to report.
    if (isReadOnlyPath(targetPath)) return

    // This apply covers a queued auto-apply of the same file; one for another file runs first.
    if (autoApply.pending()?.[0] === targetPath) autoApply.cancel()
    else autoApply.flush()

    const e = engineRef.current
    if (!e) return setError('Engine not initialized')

    const getContent = (p) => fileContents[p] ?? ''
    const result = applyFileToEngine(e, { targetPath, getContent, defaultVertPath, defaultFragPath, sceneScriptPath })
    if (result !== undefined) setError(result)
  }

  useEffect(() => {
    const handleKeyDown = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setIsCommandPaletteOpen((prev) => !prev)
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'o') {
        e.preventDefault()
        handleOpenLocalFile()
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        handleSaveActiveFile()
      } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault()
        handleApply()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [activeTabPath, openFiles, fileContents])

  const selectFile = useCallback(async (path) => {
    await loadFileContent(path)
    setOpenFiles((prev) => {
      if (prev.some((f) => f.path === path)) return prev
      const name = path.split('/').pop()
      const role = path.includes('/engine/') ? 'readonly' : 'editable'
      return [...prev, { path, name, role, isDirty: false }]
    })
    setActiveTabPath(path)
  }, [loadFileContent])

  function closeTab(path) {
    const next = openFiles.filter((f) => f.path !== path)
    setOpenFiles(next)
    if (activeTabPath === path && next.length) setActiveTabPath(next[0].path)
  }

  const toggleFolder = useCallback((path) => {
    setExpandedFolders((prev) => ({ ...prev, [path]: prev[path] === false }))
  }, [])

  function resetActiveFile() {
    setFileContents((prev) => ({ ...prev, [activeTabPath]: editableDefaults[activeTabPath] ?? '' }))
  }

  return {
    openFiles,
    activeTabPath,
    selectTab: setActiveTabPath,
    autoRefresh,
    setAutoRefresh,
    fileContents,
    expandedFolders,
    activeFileContent: fileContents[activeTabPath] ?? '',
    activeFileMode: editorModeForPath(activeTabPath),
    activeFileReadOnly: isReadOnlyPath(activeTabPath),
    loadFileContent,
    handleOpenLocalFile,
    handleSaveActiveFile,
    handleFileContentChange,
    handleApply,
    selectFile,
    closeTab,
    toggleFolder,
    resetActiveFile,
  }
}
