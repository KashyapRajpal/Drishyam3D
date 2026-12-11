const toByte = (c) => Math.round(Math.min(1, Math.max(0, Number(c) || 0)) * 255)

/** [r,g,b] in 0..1 -> '#rrggbb' (what <input type="color"> speaks). */
export function rgbToHex(rgb) {
  return '#' + rgb.slice(0, 3).map((c) => toByte(c).toString(16).padStart(2, '0')).join('')
}

/** '#rrggbb' -> [r,g,b] in 0..1; white for anything malformed. */
export function hexToRgb(hex) {
  const match = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim())
  if (!match) return [1, 1, 1]
  const n = parseInt(match[1], 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((b) => b / 255)
}
