/**
 * Helper utilities for opening and saving local files via standard web APIs.
 * Supports File System Access API (showOpenFilePicker / showSaveFilePicker) with input/blob fallback.
 */

/**
 * Opens a hidden <input type="file"> and resolves with the chosen files, or []
 * when the dialog is dismissed. There is no cancel event on file inputs, so a
 * window refocus without a change event (after a short grace period) is
 * treated as a cancel.
 */
export function pickFilesViaInput({ accept, multiple = false }) {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept
    if (multiple) input.multiple = true
    let resolved = false

    const handleFocus = () => {
      setTimeout(() => {
        if (!resolved) {
          resolved = true
          window.removeEventListener('focus', handleFocus)
          resolve([])
        }
      }, 500)
    }

    input.onchange = () => {
      resolved = true
      window.removeEventListener('focus', handleFocus)
      resolve(Array.from(input.files || []))
    }

    window.addEventListener('focus', handleFocus, { once: true })
    input.click()
  })
}

export async function openTextFile() {
  if (typeof window !== 'undefined' && typeof window.showOpenFilePicker === 'function') {
    try {
      const [handle] = await window.showOpenFilePicker({
        types: [
          {
            description: 'JavaScript & Shader Files (*.js, *.wgsl, *.vert, *.frag, *.glsl)',
            accept: {
              'text/javascript': ['.js', '.mjs'],
              'application/javascript': ['.js', '.mjs'],
              'text/plain': ['.wgsl', '.glsl', '.vert', '.frag', '.txt', '.effect', '.js'],
            },
          },
        ],
        multiple: false,
      })
      const file = await handle.getFile()
      const text = await file.text()
      return { name: file.name, text, handle }
    } catch (err) {
      if (err.name === 'AbortError') return null
      console.warn('showOpenFilePicker failed, falling back to input element picker:', err)
    }
  }

  // Fallback for browsers without File System Access API or on picker failure
  const [file] = await pickFilesViaInput({ accept: '.wgsl,.glsl,.vert,.frag,.effect,.txt,.js,.mjs,text/javascript,text/plain' })
  if (!file) return null
  const text = await file.text()
  return { name: file.name, text, handle: null }
}

export async function saveTextFile(handle, text, defaultName = 'shader.wgsl') {
  if (handle && 'createWritable' in handle) {
    try {
      const writable = await handle.createWritable()
      await writable.write(text)
      await writable.close()
      return handle
    } catch (err) {
      console.warn('Silent save failed, attempting Save As picker fallback', err)
    }
  }
  return saveTextFileAs(text, defaultName)
}

export async function saveTextFileAs(text, suggestedName = 'shader.wgsl') {
  if (typeof window !== 'undefined' && typeof window.showSaveFilePicker === 'function') {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName,
        types: [
          {
            description: 'Shader / Script File',
            accept: {
              'text/javascript': ['.js', '.mjs'],
              'application/javascript': ['.js'],
              'text/plain': ['.wgsl', '.glsl', '.vert', '.frag', '.txt', '.effect', '.js'],
            },
          },
        ],
      })
      const writable = await handle.createWritable()
      await writable.write(text)
      await writable.close()
      return handle
    } catch (err) {
      if (err.name === 'AbortError') return null
      throw err
    }
  }

  // Fallback blob download
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = suggestedName
  a.click()
  setTimeout(() => {
    try { URL.revokeObjectURL(url) } catch (e) { /* ignore */ }
  }, 1000)
  return null
}
