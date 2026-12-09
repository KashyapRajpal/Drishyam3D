import React from 'react'
import { RAY_SETTING_OPTIONS } from '../ray-control-state.js'
import { isProgressiveRenderMode } from '../scene-features.js'
import { capToSlider, sliderToCap, SAMPLE_CAP_SLIDER_MIN, SAMPLE_CAP_SLIDER_MAX } from '../lib/sampleCapSlider.js'
import { formatSampleCount, formatSppProgress, isSppDone } from '../lib/sppProgress.js'
import { ChoiceRow, SliderRow } from './FormControls.jsx'
import { LightControls } from './LightControls.jsx'

const MODES = [
  { value: 'raster', label: 'Raster' },
  { value: 'raytrace-cpu', label: 'CPU path tracing' },
  { value: 'raytrace-gpu', label: 'GPU path tracing', webgpu: true },
  { value: 'hybrid-shadows', label: 'Hybrid ray-traced shadows', webgpu: true },
]

function getModeHint(mode, { backend, hasRayScene, hasHybridScene }) {
  if (mode.value === 'raster') return 'Standard rasterized rendering'
  if (mode.webgpu && backend !== 'webgpu') return 'Switches backend to WebGPU and activates ' + mode.label
  if (mode.value === 'hybrid-shadows' && !hasHybridScene) return 'Loads sample scene and activates hybrid shadows'
  if (!hasRayScene) return 'Loads Cornell Box example and starts ' + mode.label
  return `Switch to ${mode.label}`
}

export function RayTracingControls({
  backend,
  availableModes,
  renderMode,
  hasRayScene,
  hasHybridScene,
  capabilities,
  paused,
  spp,
  sppCap,
  showSampleCap,
  raySettings,
  hybridLight,
  onSelectMode,
  onTogglePause,
  onResetAccumulation,
  onChangeRaySettings,
  onChangeHybridLight,
}) {
  const progressive = isProgressiveRenderMode(renderMode)
  const rayMode = renderMode !== 'raster'

  return (
    <>
      <div className="menu-label ray-menu-label">Render Mode</div>
      {MODES.filter((mode) => !availableModes || availableModes.includes(mode.value)).map((mode) => {
        const capability = capabilities?.[mode.value]
        const isUnavailable = capability && capability.available === false
        const hint = isUnavailable
          ? (capability.reason || 'Mode is unavailable on this device/configuration')
          : getModeHint(mode, { backend, hasRayScene, hasHybridScene })
        const isCurrent = renderMode === mode.value
        return (
          <a
            key={mode.value}
            href="#"
            className={`${isCurrent ? 'active-item' : ''} ${isUnavailable ? 'disabled' : ''}`}
            title={hint}
            aria-disabled={isUnavailable ? 'true' : undefined}
            tabIndex={isUnavailable ? -1 : 0}
            onClick={(event) => {
              event.preventDefault()
              if (isUnavailable) return
              onSelectMode(mode.value)
            }}
          >
            <span>{mode.label}</span>
            {isCurrent && <span style={{ color: '#38bdf8' }}>✓</span>}
          </a>
        )
      })}
      {rayMode && (
        <>
          <div className="menu-separator" />
          {progressive ? (
            <div className="ray-controls-panel">
              <div className="menu-label ray-menu-label">Progressive Path Tracing</div>
              <div className="ray-control-row">
                <span className="ray-control-label">Current SPP</span>
                <output className="ray-readout">
                  {formatSppProgress(spp, sppCap)}
                  {isSppDone(spp, sppCap) && ' · done'}
                </output>
              </div>
              {showSampleCap && (
                <SliderRow
                  label="Max samples"
                  min={SAMPLE_CAP_SLIDER_MIN}
                  max={SAMPLE_CAP_SLIDER_MAX}
                  step={1}
                  value={capToSlider(raySettings.maxSamples)}
                  format={(position) => formatSampleCount(sliderToCap(position))}
                  onChange={(position) => onChangeRaySettings({ maxSamples: sliderToCap(position) })}
                />
              )}
              <ChoiceRow
                label="Max bounces"
                value={raySettings.maxBounces}
                options={RAY_SETTING_OPTIONS}
                onChange={(maxBounces) => onChangeRaySettings({ maxBounces })}
              />
              <ChoiceRow
                label="Samples/frame"
                value={raySettings.samplesPerFrame}
                options={RAY_SETTING_OPTIONS}
                onChange={(samplesPerFrame) => onChangeRaySettings({ samplesPerFrame })}
              />
              <a href="#" onClick={(event) => { event.preventDefault(); onTogglePause() }}>
                {paused ? '▶ Resume accumulation' : '⏸ Pause accumulation'}
              </a>
              <a href="#" onClick={(event) => { event.preventDefault(); onResetAccumulation() }}>
                🔄 Reset accumulation
              </a>
            </div>
          ) : (
            <div className="ray-controls-panel">
              <div className="menu-label ray-menu-label">Hybrid Lighting</div>
              <LightControls light={hybridLight} onChange={onChangeHybridLight} />
              <div className="ray-control-caption">Animation + rendering</div>
              <a href="#" onClick={(event) => { event.preventDefault(); onTogglePause() }}>
                {paused ? '▶ Resume live scene' : '⏸ Pause live scene'}
              </a>
            </div>
          )}
        </>
      )}
    </>
  )
}
