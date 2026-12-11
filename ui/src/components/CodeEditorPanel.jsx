import React, { useRef, useEffect } from 'react'
import CodeMirror from 'codemirror'
import 'codemirror/lib/codemirror.css'
import 'codemirror/theme/dracula.css'
import 'codemirror/mode/javascript/javascript'
import 'codemirror/mode/clike/clike'

// CodeMirror owns the document, so React pushes only what changed. The instance is
// created once; each prop has its own sync effect that touches CodeMirror only when
// the editor does not already hold that value (setting mode or value on every keystroke
// would re-highlight the document or move the cursor).
function CodeEditor({ value, onChange, mode, readOnly }) {
  const hostRef = useRef(null)
  const cmRef = useRef(null)
  const isSettingRef = useRef(false)
  const onChangeRef = useRef(onChange)
  const readOnlyOption = readOnly ? 'nocursor' : false

  useEffect(() => {
    onChangeRef.current = onChange
  }, [onChange])

  // Declared first so it runs before the sync effects. Mount-only.
  useEffect(() => {
    if (!hostRef.current) return

    const cm = CodeMirror(hostRef.current, {
      value: value || '',
      lineNumbers: true,
      theme: 'dracula',
      mode,
      readOnly: readOnlyOption,
      indentUnit: 2,
      tabSize: 2,
    })
    cm.on('change', (inst) => {
      if (isSettingRef.current) return
      if (typeof onChangeRef.current === 'function') {
        onChangeRef.current(inst.getValue())
      }
    })
    cmRef.current = cm

    // StrictMode mounts twice in development: drop this instance so the next mount starts clean.
    return () => {
      cm.getWrapperElement().remove()
      cmRef.current = null
    }
  }, [])

  useEffect(() => {
    const cm = cmRef.current
    if (cm && cm.getOption('mode') !== mode) cm.setOption('mode', mode)
  }, [mode])

  useEffect(() => {
    const cm = cmRef.current
    if (cm && cm.getOption('readOnly') !== readOnlyOption) cm.setOption('readOnly', readOnlyOption)
  }, [readOnlyOption])

  useEffect(() => {
    const cm = cmRef.current
    const next = value || ''
    if (!cm || cm.getValue() === next) return
    isSettingRef.current = true
    cm.setValue(next)
    isSettingRef.current = false
  }, [value])

  return <div className="code-editor" ref={hostRef} />
}

export function CodeEditorPanel({
  openFiles,
  activeTabPath,
  onSelectTab,
  onCloseTab,
  onFileContentChange,
  activeFileContent,
  activeFileMode,
  activeFileReadOnly,
  autoRefresh,
  setAutoRefresh,
  onApply,
  onResetActive,
  onSaveActiveFile,
  error,
}) {
  return (
    <aside className="right-panel flex-panel">
      {/* Editor Tabs Header */}
      <div className="editor-tabs">
        {openFiles.map((file) => {
          const isActive = file.path === activeTabPath
          const isDirty = file.isDirty
          return (
            <div
              key={file.path}
              className={`tab ${isActive ? 'active' : ''} ${isDirty ? 'dirty' : ''}`}
              onClick={() => onSelectTab(file.path)}
            >
              <span className="tab-label">
                {file.name}
                {isDirty && ' *'}
              </span>
              {openFiles.length > 1 && (
                <button
                  type="button"
                  className="tab-close"
                  title="Close tab"
                  onClick={(e) => {
                    e.stopPropagation()
                    onCloseTab(file.path)
                  }}
                >
                  ×
                </button>
              )}
            </div>
          )
        })}
      </div>

      {/* Editor Code Area */}
      <div className="editor-area">
        <CodeEditor
          value={activeFileContent}
          mode={activeFileMode}
          readOnly={activeFileReadOnly}
          onChange={(val) => onFileContentChange(activeTabPath, val)}
        />
      </div>

      {/* Error Console Banner */}
      {error && (
        <div className="error-banner">
          <span className="error-icon">⚠️</span>
          <span className="error-text">{error}</span>
        </div>
      )}

      {/* Footer Toolbar */}
      <div className="editor-footer">
        <button
          type="button"
          className="btn primary-btn"
          disabled={activeFileReadOnly}
          onClick={() => onApply()}
          title="Apply Shader / Script (Cmd+Enter)"
        >
          <span>⚡ Apply</span>
          <kbd>⌘↵</kbd>
        </button>
        <button
          type="button"
          className="btn secondary-btn"
          disabled={activeFileReadOnly}
          onClick={() => onSaveActiveFile()}
          title="Save file to local disk (Cmd+S)"
        >
          <span>💾 Save</span>
          <kbd>⌘S</kbd>
        </button>
        <button
          type="button"
          className="btn subtle-btn"
          disabled={activeFileReadOnly}
          onClick={() => onResetActive()}
        >
          Reset
        </button>

        <label className="auto-refresh-label">
          <input
            type="checkbox"
            checked={autoRefresh}
            onChange={(e) => setAutoRefresh(e.target.checked)}
          />
          <span>Auto Apply</span>
        </label>
      </div>
    </aside>
  )
}

export default CodeEditorPanel
