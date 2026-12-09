import { useState, useEffect, useCallback } from 'react'
import { openTextFile, saveTextFile } from '../lib/fileAccess.js'
import {
  roleForLocalFile,
  editorModeForPath,
  isReadOnlyPath,
  applyFileToEngine,
} from '../lib/editorFiles.js'
import {
  sceneScriptPath,
  defaultVertPath,
  defaultFragPath,
  editableDefaults,
  fileContentMap,
  initialOpenFiles,
} from '../bundledSources.js'

/** Code editor state: tabs, contents, load/save/apply, and the editor shortcuts. */
export function useEditorFiles({ engineRef, setError, setUiMode, setShowEditorPanel, setIsCommandPaletteOpen }) {
  const [openFiles, setOpenFiles] = useState(initialOpenFiles)
  const [activeTabPath, setActiveTabPath] = useState(sceneScriptPath || '')
  const [autoRefresh, setAutoRefresh] = useState(false)
  const [fileContents, setFileContents] = useState(() => ({ ...editableDefaults }))
  const [expandedFolders, setExpandedFolders] = useState({})

  const loadFileContent = useCallback(async (path) => {
    if (!path) return ''
    if (fileContents[path] !== undefined) return fileContents[path]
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
  }, [fileContents])

  useEffect(() => {
    if (activeTabPath && fileContents[activeTabPath] === undefined) {
      loadFileContent(activeTabPath)
    }
  }, [activeTabPath, fileContents, loadFileContent])

  async function handleOpenLocalFile() {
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
  }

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
    setOpenFiles((prev) =>
      prev.map((f) => (f.path === path ? { ...f, isDirty: true } : f))
    )
    if (autoRefresh) {
      handleApply(path, val)
    }
  }

  function handleApply(targetPath = activeTabPath, contentOverride = null) {
    const e = engineRef.current
    if (!e) return setError('Engine not initialized')

    const getContent = (p) => (p === targetPath && contentOverride !== null ? contentOverride : (fileContents[p] ?? ''))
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

  async function selectFile(path) {
    await loadFileContent(path)
    if (!openFiles.some((f) => f.path === path)) {
      const name = path.split('/').pop()
      const role = path.includes('/engine/') ? 'readonly' : 'editable'
      setOpenFiles((prev) => [...prev, { path, name, role, isDirty: false }])
    }
    setActiveTabPath(path)
  }

  function closeTab(path) {
    const next = openFiles.filter((f) => f.path !== path)
    setOpenFiles(next)
    if (activeTabPath === path && next.length) setActiveTabPath(next[0].path)
  }

  function toggleFolder(path) {
    setExpandedFolders((prev) => ({ ...prev, [path]: prev[path] === false }))
  }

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
