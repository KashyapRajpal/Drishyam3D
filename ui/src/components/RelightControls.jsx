import React from 'react'
import { SABERCAT_URL } from '../lib/externalLinks.js'
import { CheckboxRow, SliderRow } from './FormControls.jsx'
import { LightControls } from './LightControls.jsx'

const format2 = (v) => v.toFixed(2)

/** The one relight body, used by the Studio menu and the View-mode panel. */
export function RelightControls({ relight, onChange, compact = false }) {
  return (
    <div className={`relight-controls ${compact ? 'compact' : ''} ${relight.enabled ? '' : 'relight-off'}`.trim()}>
      <CheckboxRow label="Relight" checked={relight.enabled} onChange={(enabled) => onChange({ enabled })} />
      <div className="relight-body">
        <LightControls light={relight.light} onChange={(light) => onChange({ light })} showColor />
        <SliderRow
          label="Ambient"
          value={relight.ambient}
          min={0}
          max={1}
          step={0.05}
          format={format2}
          onChange={(ambient) => onChange({ ambient })}
        />
        <SliderRow
          label="Relight amount"
          value={relight.amount}
          min={0}
          max={1}
          step={0.05}
          format={format2}
          onChange={(amount) => onChange({ amount })}
        />
        <div className="ray-control-caption">0 = original capture lighting, 1 = new light only</div>
      </div>
      <div className="relight-hint">
        Approximate: normals from each splat's flattest axis. Lighting baked into the capture remains — blend it with Relight amount.
      </div>
      <div className="relight-hint">
        Full relighting with ray-traced shadows →{' '}
        <a href={SABERCAT_URL} target="_blank" rel="noopener noreferrer">Sabercat (Windows)</a>
      </div>
    </div>
  )
}
