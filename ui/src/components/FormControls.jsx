import React from 'react'

/** Shared control rows (ray-tracing menu, effects panel). Styled by the `ray-*` classes. */

export function ChoiceRow({ label, value, options, onChange }) {
  return (
    <div className="ray-control-row">
      <span className="ray-control-label">{label}</span>
      <div className="ray-choice-group">
        {options.map((option) => (
          <button
            key={option}
            type="button"
            className={`ray-choice ${value === option ? 'selected' : ''}`}
            aria-pressed={value === option}
            onClick={() => onChange(option)}
          >
            {option}
          </button>
        ))}
      </div>
    </div>
  )
}

/** One labelled range slider with a live value readout. */
export function SliderRow({ label, value, min, max, step, onChange, format = (v) => v.toFixed(1), className = '' }) {
  return (
    <label className={`ray-slider-row ${className}`.trim()}>
      <span>{label}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
      />
      <output>{format(value)}</output>
    </label>
  )
}

export function CheckboxRow({ label, checked, onChange, className = '' }) {
  return (
    <label className={`ray-slider-row ${className}`.trim()}>
      <span>{label}</span>
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
    </label>
  )
}
