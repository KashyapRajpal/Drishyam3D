import React from 'react'
import { formatCount } from '../lib/formatCount.js'
import { formatSppProgress, isSppDone } from '../lib/sppProgress.js'

const ms = (value) => (value != null ? `${value.toFixed(2)}ms` : '—')

export function StatsOverlay({ stats, showStats }) {
  if (!showStats || !stats) return null

  const isCpuRayTracing = stats.renderMode === 'raytrace-cpu'
  const isGpuRayTracing = stats.renderMode === 'raytrace-gpu'
  const isHybridRayTracing = stats.renderMode === 'hybrid-shadows'
  const sppText = formatSppProgress(stats.spp, stats.sppCap)
  const sppDone = isSppDone(stats.spp, stats.sppCap) ? ' · done' : ''

  return (
    <div className="stats-overlay-hud glass-hud">
      <div className="stats-header">
        <span className="stats-badge">PERFORMANCE</span>
        <span className="stats-backend">
          {stats.backend?.toUpperCase()}
          {stats.adapter && <> · {stats.adapter}</>}
        </span>
      </div>

      <div className="stats-content">
        {isCpuRayTracing ? (
          <>
            <div>CPU Path Tracing · {sppText} spp{sppDone}</div>
            <div>{formatCount(stats.raysPerSecond || 0)} rays/s · {(stats.frameMs || 0).toFixed(1)}ms pass</div>
          </>
        ) : isGpuRayTracing ? (
          <>
            <div>GPU Path Tracing · {sppText} spp{sppDone}</div>
            <div>{stats.fps} FPS ({stats.frameMs}ms)</div>
          </>
        ) : isHybridRayTracing ? (
          <>
            <div>Hybrid Ray-traced Shadows</div>
            <div>{stats.fps} FPS ({stats.frameMs}ms)</div>
          </>
        ) : (
          // frameMs is CPU time to encode the frame, not GPU frame time — label it so
          // it isn't misread next to a GPU-bound FPS.
          <div className="fps-value">{stats.fps} <span className="fps-unit">FPS</span> <span className="ms-unit">(CPU {stats.frameMs}ms)</span></div>
        )}

        <div className="stats-kind">{stats.drawableKind}</div>

        {stats.triangleCount > 0 && (
          <div className="stats-triangles">{formatCount(stats.triangleCount)} triangles</div>
        )}
        {stats.blasBuildMs > 0 && <div className="stats-accent">BLAS {stats.blasBuildMs.toFixed(2)}ms</div>}
        {stats.tlasBuildMs > 0 && <div className="stats-accent">TLAS {stats.tlasBuildMs.toFixed(2)}ms</div>}

        {stats.splatCount > 0 && (
          <div className="stats-splats">
            <div>{formatCount(stats.splatCount)} splats</div>
            {stats.reductionMode === 'culled' && (
              <div className="stats-vis">
                {formatCount(stats.visibleSplats)} visible ({Math.round((1 - stats.visibleSplats / stats.splatCount) * 100)}% culled)
              </div>
            )}
            {stats.splatRenderMode === 'tile' ? (
              <>
                <div className="stats-timing">Preprocess: {ms(stats.passMs?.preprocess)}</div>
                <div className="stats-timing">Bin: {ms(stats.passMs?.bin)}</div>
                <div className="stats-timing">Radix: {ms(stats.passMs?.radix)}</div>
                <div className="stats-timing">Ranges: {ms(stats.passMs?.ranges)}</div>
                <div className="stats-timing">Composite: {ms(stats.passMs?.composite)}</div>
                {stats.tileList && (
                  <div className={stats.tileList.overflow ? 'stats-warning' : 'stats-vis'}>
                    Tile list: {formatCount(stats.tileList.entries)} / {formatCount(stats.tileList.capacity)}
                    {stats.tileList.overflow ? ' — overflow, growing' : ''}
                  </div>
                )}
              </>
            ) : (
              <>
                <div className="stats-timing">Sort: {ms(stats.passMs?.sort)}</div>
                <div className="stats-timing">Render: {ms(stats.passMs?.render)}</div>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
