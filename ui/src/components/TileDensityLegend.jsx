import React, { useMemo } from 'react'
import { DENSITY_TICKS, densityGradientCss, densityToUnit } from '@engine/tile-density.js'
import { formatCount } from '../lib/formatCount.js'

/**
 * Legend for the tile renderer's density heatmap: the colour scale (log2, same
 * colormap as the shader) plus the latest per-tile overlap summary read back
 * from the GPU.
 */
export function TileDensityLegend({ density }) {
  const gradient = useMemo(() => densityGradientCss(), [])

  return (
    <div className="tile-density-legend glass-hud" role="note" aria-label="Tile density legend">
      <div className="tile-density-title">Splats per 16×16 tile</div>
      <div className="tile-density-bar" style={{ background: gradient }} />
      <div className="tile-density-ticks">
        {DENSITY_TICKS.map((tick) => (
          <span key={tick} style={{ left: `${densityToUnit(tick) * 100}%` }}>{formatCount(tick)}</span>
        ))}
      </div>
      {density ? (
        <div className="tile-density-summary">
          <div>max <strong>{formatCount(density.maxPerTile)}</strong> · mean <strong>{formatCount(Math.round(density.meanPerOccupiedTile))}</strong> per occupied tile</div>
          <div>{formatCount(density.occupiedTiles)}/{formatCount(density.tiles)} tiles occupied · <strong>{formatCount(density.totalEntries)}</strong> splat×tile entries</div>
        </div>
      ) : (
        <div className="tile-density-summary tile-density-pending">Measuring…</div>
      )}
    </div>
  )
}
