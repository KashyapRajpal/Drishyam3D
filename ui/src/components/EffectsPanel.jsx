import React from 'react'
import { CheckboxRow, SliderRow } from './FormControls.jsx'

const formatValue = (param) => (value) => {
  if (param.type === 'int') return String(value)
  return Number(value).toFixed(param.step < 0.1 ? 2 : 1)
}

/**
 * Reorderable post-processing stack. Controls are generated from the effect's
 * parsed `//! param` pragmas, so a new effect shader needs no UI code.
 */
export function EffectsPanel({ catalog, stack, onToggle, onMove, onParam, onClose }) {
  const byId = new Map(catalog.map((effect) => [effect.id, effect]))
  return (
    <div className="effects-panel glass-hud" role="group" aria-label="Post-processing effects">
      <div className="effects-header">
        <span className="stats-badge">POST-PROCESSING</span>
        <button type="button" className="ray-choice" title="Close" onClick={onClose}>×</button>
      </div>
      {stack.map((entry, index) => {
        const effect = byId.get(entry.id)
        if (!effect) return null
        return (
          <div key={entry.id} className={`effect-card ${entry.enabled ? 'enabled' : ''}`} data-effect={entry.id}>
            <div className="effect-card-head">
              <CheckboxRow
                className="effect-toggle"
                label={effect.label}
                checked={entry.enabled}
                onChange={(enabled) => onToggle(entry.id, enabled)}
              />
              <span className="effect-order">
                <button
                  type="button"
                  className="ray-choice"
                  title="Run earlier"
                  aria-label={`Move ${effect.label} up`}
                  disabled={index === 0}
                  onClick={() => onMove(entry.id, -1)}
                >↑</button>
                <button
                  type="button"
                  className="ray-choice"
                  title="Run later"
                  aria-label={`Move ${effect.label} down`}
                  disabled={index === stack.length - 1}
                  onClick={() => onMove(entry.id, 1)}
                >↓</button>
              </span>
            </div>
            {effect.params.map((param) => {
              const value = entry.params?.[param.name] ?? param.default
              return param.type === 'bool' ? (
                <CheckboxRow
                  key={param.name}
                  label={param.name}
                  checked={!!value}
                  onChange={(checked) => onParam(entry.id, param.name, checked ? 1 : 0)}
                />
              ) : (
                <SliderRow
                  key={param.name}
                  label={param.name}
                  value={value}
                  min={param.min}
                  max={param.max}
                  step={param.type === 'int' ? 1 : param.step}
                  format={formatValue(param)}
                  onChange={(next) => onParam(entry.id, param.name, next)}
                />
              )
            })}
          </div>
        )
      })}
    </div>
  )
}
