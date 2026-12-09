import { useMemo } from 'react'
import { buildTree, shaderFilesForBackend } from '../lib/fileTree.js'
import { shaderFiles, engineFiles, sceneFiles } from '../bundledSources.js'

// Engine and scene files are fixed at build time, so their trees are built once.
const engineTree = buildTree(engineFiles, 'scripts/engine/')
const sceneTree = buildTree(sceneFiles, 'scripts/')

/** Explorer trees; the shader tree only lists shaders the active backend can use. */
export function useFileTrees(backend) {
  const shaderTree = useMemo(
    () => buildTree(shaderFilesForBackend(shaderFiles, backend), 'assets/shaders/'),
    [backend],
  )
  return { shaderTree, engineTree, sceneTree }
}
