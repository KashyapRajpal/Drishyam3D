import { useEffect, useMemo, useState } from 'react'
import {
  reconcileStack,
  visibleStack,
  dropDisallowed,
  setEffectEnabled,
  setEffectParam,
  clearEffects,
  moveEffect,
} from '../lib/effectStack.js'
import { createFrameCoalescer } from '../lib/rafCoalesce.js'

/** Post-processing stack state, engine sync and panel handlers. */
export function usePostEffects({ engineRef, engineReady, postEffectIds }) {
  const [showEffects, setShowEffects] = useState(false)
  const [effectCatalog, setEffectCatalog] = useState([])
  // Every catalog effect, in run order; effects start disabled.
  const [effectStack, setEffectStack] = useState([])

  const postEffectKey = postEffectIds.join(',')
  const hasPostEffects = postEffectIds.length > 0

  // The catalog comes from the engine (parsed from the effect shaders' pragmas),
  // so it is re-read on every (re)init; existing order and values are kept.
  useEffect(() => {
    if (!engineReady || !engineRef.current) return
    const catalog = engineRef.current.getPostEffectCatalog?.() ?? []
    setEffectCatalog(catalog)
    setEffectStack((prev) => reconcileStack(catalog, prev))
  }, [engineReady])

  // Drop effects the scene/mode can't run (e.g. DoF after loading a splat),
  // like the splat debug view, instead of leaving them on but inert.
  useEffect(() => {
    setEffectStack((prev) => dropDisallowed(prev, postEffectKey ? postEffectKey.split(',') : []))
  }, [postEffectKey])

  const engineEffectStack = useMemo(
    () => visibleStack(effectStack, postEffectKey ? postEffectKey.split(',') : []),
    [effectStack, postEffectKey],
  )

  // Slider drags change the stack many times a frame; the engine gets the latest one per frame.
  const pusher = useMemo(
    () => createFrameCoalescer((stack) => engineRef.current?.setPostEffects?.(stack)),
    [engineRef],
  )
  useEffect(() => {
    if (engineReady) pusher.push(engineEffectStack)
  }, [engineReady, engineEffectStack, pusher])
  useEffect(() => () => pusher.cancel(), [pusher])

  return {
    effectCatalog,
    engineEffectStack,
    effectsPanelVisible: showEffects && hasPostEffects,
    showEffects,
    toggleEffectsPanel: () => setShowEffects((v) => !v),
    closeEffectsPanel: () => setShowEffects(false),
    clearAllEffects: () => setEffectStack(clearEffects),
    toggleEffect: (id, enabled) => setEffectStack((prev) => setEffectEnabled(prev, id, enabled)),
    moveEffectBy: (id, direction) => setEffectStack((prev) => moveEffect(prev, postEffectIds, id, direction)),
    setEffectParamValue: (id, name, value) => setEffectStack((prev) => setEffectParam(prev, id, name, value)),
  }
}
