import React from 'react'
import { LIGHT_TYPES } from '../../../scripts/engine/light-model.js'
import { ChoiceRow, ColorRow, SliderRow } from './FormControls.jsx'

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

/** Light type / intensity / direction-or-position editor shared by hybrid shadows and splat relight. */
export function LightControls({ light, onChange, showColor = false }) {
  return (
    <>
      <ChoiceRow
        label="Light type"
        value={light.type}
        options={LIGHT_TYPES}
        onChange={(type) => onChange({ type })}
      />
      <SliderRow
        className="ray-intensity-row"
        label="Intensity"
        value={light.intensity}
        min={0}
        max={5}
        step={0.1}
        onChange={(intensity) => onChange({ intensity })}
      />
      {showColor && (
        <ColorRow label="Light colour" value={light.color} onChange={(color) => onChange({ color })} />
      )}
      {light.type === 'directional' ? (
        <VectorControl
          label="Light direction"
          value={light.direction}
          min={-1}
          max={1}
          step={0.1}
          onChange={(direction) => onChange({ direction })}
        />
      ) : (
        <VectorControl
          label="Light position"
          value={light.position}
          min={-10}
          max={10}
          step={0.1}
          onChange={(position) => onChange({ position })}
        />
      )}
    </>
  )
}
