/**
 * Progress text for progressive path tracing. Shared by the ray-tracing menu,
 * the stats HUD and the floating bar so all three read the same way.
 */

/** Thousands-grouped integer: 100000 -> "100,000". */
export function formatSampleCount(n) {
  const whole = Number.isFinite(n) ? Math.round(n) : 0
  return String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/** "1,234 / 100,000" when a cap is known, otherwise just "1,234". */
export function formatSppProgress(spp, sppCap) {
  const count = formatSampleCount(spp || 0)
  return sppCap ? `${count} / ${formatSampleCount(sppCap)}` : count
}

/** True once the accumulated samples have reached the cap. */
export function isSppDone(spp, sppCap) {
  return !!sppCap && (spp || 0) >= sppCap
}
