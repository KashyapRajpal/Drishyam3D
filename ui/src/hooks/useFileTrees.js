import { useMemo } from 'react'
import { buildTree } from '../lib/fileTree.js'
import { shaderFiles, engineFiles, sceneFiles } from '../bundledSources.js'

/** Explorer trees; the shader tree only lists shaders the active backend can use. */
export function useFileTrees(backend) {
  const visibleShaderFiles = useMemo(() => {
    return Object.fromEntries(
      Object.entries(shaderFiles).filter(([path]) => {
        if (backend === 'webgpu') return path.endsWith('.wgsl')
        return path.endsWith('.vert') || path.endsWith('.frag') || path.endsWith('.glsl')
      })
    )
  }, [backend])

  return {
    shaderTree: buildTree(visibleShaderFiles, 'assets/shaders/'),
    engineTree: buildTree(engineFiles, 'scripts/engine/'),
    sceneTree: buildTree(sceneFiles, 'scripts/'),
  }
}
