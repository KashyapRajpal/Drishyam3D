/**
 * Pure helpers for the post-processing effect stack held in App state.
 *
 * A stack is [{ id, enabled, params: { name: value } }] in execution order and
 * always lists every catalog effect, so toggling a scene that offers fewer
 * effects (splats have no DoF) never loses the user's settings for the rest.
 */

const defaultParams = (effect) =>
  Object.fromEntries(effect.params.map((param) => [param.name, param.default]))

/** One disabled entry per catalog effect, keeping any previous order/values. */
export function reconcileStack(catalog, previous = []) {
  const known = new Set(catalog.map((effect) => effect.id))
  const kept = previous.filter((entry) => known.has(entry.id))
  const present = new Set(kept.map((entry) => entry.id))
  const added = catalog
    .filter((effect) => !present.has(effect.id))
    .map((effect) => ({ id: effect.id, enabled: false, params: defaultParams(effect) }))
  const merged = [...kept, ...added]
  const unchanged = merged.length === previous.length && merged.every((entry, i) => entry === previous[i])
  return unchanged ? previous : merged
}

/** The entries the engine should see: only effects the current scene supports. */
export function visibleStack(stack, allowedIds) {
  return stack.filter((entry) => allowedIds.includes(entry.id))
}

/** Switches off effects the scene no longer supports; returns the same array if none. */
export function dropDisallowed(stack, allowedIds) {
  if (!stack.some((entry) => entry.enabled && !allowedIds.includes(entry.id))) return stack
  return stack.map((entry) => (entry.enabled && !allowedIds.includes(entry.id) ? { ...entry, enabled: false } : entry))
}

export function setEffectEnabled(stack, id, enabled) {
  return stack.map((entry) => (entry.id === id ? { ...entry, enabled } : entry))
}

export function setEffectParam(stack, id, name, value) {
  return stack.map((entry) => (entry.id === id ? { ...entry, params: { ...entry.params, [name]: value } } : entry))
}

export function clearEffects(stack) {
  return stack.some((entry) => entry.enabled) ? stack.map((entry) => ({ ...entry, enabled: false })) : stack
}

/**
 * Moves an effect one step earlier (-1) or later (+1) among the *visible* ones,
 * by swapping with its visible neighbour so hidden entries keep their slots.
 */
export function moveEffect(stack, allowedIds, id, direction) {
  const visibleIds = stack.filter((entry) => allowedIds.includes(entry.id)).map((entry) => entry.id)
  const at = visibleIds.indexOf(id)
  const neighbour = visibleIds[at + direction]
  if (at < 0 || neighbour === undefined) return stack
  const next = [...stack]
  const a = next.findIndex((entry) => entry.id === id)
  const b = next.findIndex((entry) => entry.id === neighbour)
  ;[next[a], next[b]] = [next[b], next[a]]
  return next
}
