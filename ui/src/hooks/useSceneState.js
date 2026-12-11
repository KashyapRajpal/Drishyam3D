import { useEffect, useState } from 'react'
import { loadShape } from '@engine/scene-ops.js'

/** What is in the viewport (primitive / loaded asset / ray scene) and its flags. */
export function useSceneState({ engineRef, geometryFactoryRef, rayCoordinatorRef, engineReady, setError }) {
  const [hasRayScene, setHasRayScene] = useState(false)
  const [hasHybridScene, setHasHybridScene] = useState(false)
  const [rayPaused, setRayPaused] = useState(false)
  const [textured, setTextured] = useState(false)
  const [currentShape, setCurrentShape] = useState('cube')
  const [hasModelLoaded, setHasModelLoaded] = useState(false)
  const [sceneKind, setSceneKind] = useState('primitive')

  // Back to the default primitive scene (callers add whatever else they reset).
  function resetSceneState(shape) {
    setHasRayScene(false)
    setHasHybridScene(false)
    setHasModelLoaded(false)
    setCurrentShape(shape)
    setTextured(false)
    setSceneKind('primitive')
  }

  function selectShape(shape) {
    setHasModelLoaded(false)
    setSceneKind('primitive')
    setCurrentShape(shape)
  }

  useEffect(() => {
    if (!engineReady || hasModelLoaded || !currentShape) return
    const engine = engineRef.current
    const geometryFactory = geometryFactoryRef.current
    if (!engine || !geometryFactory) return
    let cancelled = false
    loadShape({ engine, geometryFactory, shape: currentShape, textured })
      .then(async () => {
        if (cancelled) return
        await rayCoordinatorRef.current?.setSceneAsset(null)
        setHasRayScene(false)
        setHasHybridScene(false)
        setError(null)
      })
      .catch((e) => { if (!cancelled) setError(e?.message || String(e)) })
    return () => { cancelled = true }
  }, [engineReady, currentShape, textured, hasModelLoaded])

  return {
    hasRayScene, setHasRayScene,
    hasHybridScene, setHasHybridScene,
    rayPaused, setRayPaused,
    textured, setTextured,
    currentShape, setCurrentShape,
    hasModelLoaded, setHasModelLoaded,
    sceneKind, setSceneKind,
    resetSceneState,
    selectShape,
  }
}
