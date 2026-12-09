import React from 'react'
import { RAY_SETTING_OPTIONS } from '../ray-control-state.js'
import { ChoiceRow, SliderRow } from './FormControls.jsx'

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

function VectorControl({ label, value, min, max, step, onChange }) {
  return (
    <div className="ray-vector-control">
      <div className="ray-control-caption">{label}</div>
      {['X', 'Y', 'Z'].map((axis, index) => (
        <SliderRow
          key={axis}
          label={axis}
          value={value[index]}
          min={min}
          max={max}
          step={step}
          onChange={(component) => {
            const next = [...value]
            next[index] = component
            onChange(next)
          }}
        />
      ))}
    </div>
  )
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
  raySettings,
  hybridLight,
  onSelectMode,
  onTogglePause,
  onResetAccumulation,
  onChangeRaySettings,
  onChangeHybridLight,
}) {
  const progressive = renderMode === 'raytrace-cpu' || renderMode === 'raytrace-gpu'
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
                <output className="ray-readout">{spp}</output>
              </div>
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
              <ChoiceRow
                label="Light type"
                value={hybridLight.type}
                options={['directional', 'point']}
                onChange={(type) => onChangeHybridLight({ type })}
              />
              <SliderRow
                className="ray-intensity-row"
                label="Intensity"
                value={hybridLight.intensity}
                min={0}
                max={5}
                step={0.1}
                onChange={(intensity) => onChangeHybridLight({ intensity })}
              />
              {hybridLight.type === 'directional' ? (
                <VectorControl
                  label="Light direction"
                  value={hybridLight.direction}
                  min={-1}
                  max={1}
                  step={0.1}
                  onChange={(direction) => onChangeHybridLight({ direction })}
                />
              ) : (
                <VectorControl
                  label="Light position"
                  value={hybridLight.position}
                  min={-10}
                  max={10}
                  step={0.1}
                  onChange={(position) => onChangeHybridLight({ position })}
                />
              )}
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
