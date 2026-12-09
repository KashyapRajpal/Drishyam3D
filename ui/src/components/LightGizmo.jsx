import React, { useEffect, useId, useRef, useState } from 'react'
import { boundsFrame } from '@engine/scene-ops.js'
import { beginGizmoDrag, buildGizmoLayout, createGizmoView, pointInView, updateGizmoDrag } from '@engine/light-gizmo-math.js'
import { rgbToHex } from '../lib/colorHex.js'
import { layoutsEqual } from '../lib/layoutEqual.js'

/**
 * Viewport gizmo for one light (light-model.js shape): a bulb (point) or a sun
 * (directional) icon with draggable X/Y/Z axes, plus a direction arrow for the
 * sun. Generic: light in, partial light out (`onChange({ position })` or
 * `onChange({ direction })`), so any light owner can mount it.
 *
 * An SVG overlay rather than a GPU pass: crisp at any size, free hit-testing
 * and cursors, and nothing enters the rendered image (goldens, post effects).
 * The SVG itself ignores the pointer; only handles take it, so a drag that
 * starts on a handle never reaches the canvas — the camera does not orbit —
 * and everywhere else the canvas behaves as before.
 *
 * Every animation frame it reads the engine's last rendered view
 * (`getViewState()`: view/projection matrices, size, drawable bounds), so it
 * tracks orbit/zoom without re-deriving the camera.
 */

const AXIS_COLORS = Object.freeze({ x: '#ff5a5a', y: '#5bd46b', z: '#5a9bff' })
const AXIS_LABELS = Object.freeze({ x: 'X', y: 'Y', z: 'Z' })
const OUTLINE = 'rgba(8, 12, 20, 0.85)'

function Arrow({ from, to, color, className = '', headSize = 9, dashed = false }) {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const len = Math.hypot(dx, dy) || 1
  const ux = dx / len, uy = dy / len
  const base = { x: to.x - ux * headSize, y: to.y - uy * headSize }
  const half = headSize * 0.55
  const head = `${to.x},${to.y} ${base.x - uy * half},${base.y + ux * half} ${base.x + uy * half},${base.y - ux * half}`
  return (
    <g className={className}>
      <line x1={from.x} y1={from.y} x2={base.x} y2={base.y} stroke={OUTLINE} strokeWidth={5} strokeLinecap="round" />
      <polygon points={head} fill={OUTLINE} stroke={OUTLINE} strokeWidth={3} strokeLinejoin="round" />
      <line
        x1={from.x} y1={from.y} x2={base.x} y2={base.y}
        stroke={color} strokeWidth={2.5} strokeLinecap="round"
        strokeDasharray={dashed ? '6 4' : undefined}
      />
      <polygon points={head} fill={color} />
    </g>
  )
}

/** Light bulb with a soft glow: the point light. */
function PointLightIcon({ color, glowId }) {
  return (
    <g className="light-gizmo-icon">
      <circle r={22} fill={`url(#${glowId})`} />
      <path
        d="M -6 5 C -6 1 -10 -1 -10 -6 A 10 10 0 1 1 10 -6 C 10 -1 6 1 6 5 Z"
        fill={color} stroke={OUTLINE} strokeWidth={2.5} strokeLinejoin="round"
      />
      <path d="M -4 -7 A 5 5 0 0 1 1 -11" fill="none" stroke="rgba(255,255,255,0.9)" strokeWidth={2} strokeLinecap="round" />
      <rect x={-5.5} y={6} width={11} height={3} rx={1} fill="#cbd5e1" stroke={OUTLINE} strokeWidth={1.5} />
      <rect x={-4.5} y={10} width={9} height={3} rx={1.5} fill="#94a3b8" stroke={OUTLINE} strokeWidth={1.5} />
    </g>
  )
}

/** Sun disc with eight rays: the directional light. */
function SunIcon({ color, glowId }) {
  const rays = Array.from({ length: 8 }, (_, i) => {
    const a = (i * Math.PI) / 4
    return { x1: Math.cos(a) * 12, y1: Math.sin(a) * 12, x2: Math.cos(a) * 19, y2: Math.sin(a) * 19 }
  })
  return (
    <g className="light-gizmo-icon">
      <circle r={24} fill={`url(#${glowId})`} />
      {rays.map((r, i) => <line key={`o${i}`} {...r} stroke={OUTLINE} strokeWidth={5.5} strokeLinecap="round" />)}
      {rays.map((r, i) => <line key={`i${i}`} {...r} stroke="#fde047" strokeWidth={3} strokeLinecap="round" />)}
      <circle r={9} fill={color} stroke={OUTLINE} strokeWidth={2.5} />
      <circle r={9} fill="none" stroke="#fde047" strokeWidth={1.5} />
    </g>
  )
}

export function LightGizmo({ light, getViewState, onChange, axisPx, edgeInset }) {
  const svgRef = useRef(null)
  const lightRef = useRef(light)
  const viewRef = useRef(null)
  const frameRef = useRef(null)
  const dragRef = useRef(null)
  const [layout, setLayout] = useState({ visible: false })
  const [hovered, setHovered] = useState(null)
  const [active, setActive] = useState(null)
  const [cameraBusy, setCameraBusy] = useState(false)
  // Unique per instance: a fixed id would make a second gizmo reference the first one's gradient.
  const glowId = `light-gizmo-glow-${useId().replace(/\W/g, '')}`

  lightRef.current = light

  // Follow the camera: rebuild the layout from the engine's latest frame. The loop
  // pauses while the page is hidden, and a frame that was already processed is skipped.
  useEffect(() => {
    let raf = 0
    let running = false
    let lastFrame
    let lastLight = null
    let lastLayout = null
    const update = () => {
      const state = getViewState?.()
      const frame = state?.frame
      const light = lightRef.current
      if (frame !== undefined && frame === lastFrame && light === lastLight) return
      lastFrame = frame
      lastLight = light
      const view = createGizmoView(state)
      viewRef.current = view
      frameRef.current = boundsFrame(state?.bounds)
      const next = view ? buildGizmoLayout(view, light, frameRef.current, { axisPx, edgeInset }) : { visible: false }
      if (!layoutsEqual(next, lastLayout)) {
        lastLayout = next
        setLayout(next)
      }
    }
    const tick = () => {
      raf = requestAnimationFrame(tick)
      update()
    }
    const start = () => {
      if (running || document.visibilityState === 'hidden') return
      running = true
      update()
      raf = requestAnimationFrame(tick)
    }
    const stop = () => {
      running = false
      cancelAnimationFrame(raf)
    }
    const onVisibilityChange = () => (document.visibilityState === 'hidden' ? stop() : start())
    document.addEventListener('visibilitychange', onVisibilityChange)
    start()
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      stop()
    }
  }, [getViewState, axisPx, edgeInset])

  // A camera drag that started on the canvas must end there: while it lasts the
  // handles ignore the pointer, so releasing over one still reaches the canvas.
  useEffect(() => {
    const down = (event) => { if (event.target instanceof HTMLCanvasElement) setCameraBusy(true) }
    const up = () => setCameraBusy(false)
    window.addEventListener('pointerdown', down, true)
    window.addEventListener('pointerup', up, true)
    window.addEventListener('pointercancel', up, true)
    return () => {
      window.removeEventListener('pointerdown', down, true)
      window.removeEventListener('pointerup', up, true)
      window.removeEventListener('pointercancel', up, true)
    }
  }, [])

  const localPoint = (event) => {
    const rect = svgRef.current.getBoundingClientRect()
    return [event.clientX - rect.left, event.clientY - rect.top]
  }

  const startDrag = (handle) => (event) => {
    if (event.button !== 0 || !viewRef.current) return
    event.preventDefault()
    event.stopPropagation()
    // Captured on the handle; move/up bubble to the SVG's listeners.
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = beginGizmoDrag(handle, lightRef.current, frameRef.current, localPoint(event))
    setActive(handle)
  }

  const moveDrag = (event) => {
    if (!dragRef.current) return
    const { change, drag } = updateGizmoDrag(dragRef.current, viewRef.current, localPoint(event))
    dragRef.current = drag
    if (change) onChange(change)
  }

  const endDrag = (event) => {
    if (!dragRef.current) return
    dragRef.current = null
    setActive(null)
    if (event.target.hasPointerCapture?.(event.pointerId)) event.target.releasePointerCapture(event.pointerId)
  }

  const handleProps = (handle, title) => ({
    className: [
      'light-gizmo-handle',
      hovered === handle && 'hovered',
      active === handle && 'active',
    ].filter(Boolean).join(' '),
    'data-handle': handle,
    onPointerDown: startDrag(handle),
    onPointerEnter: () => setHovered(handle),
    onPointerLeave: () => setHovered((h) => (h === handle ? null : h)),
    children: <title>{title}</title>,
  })

  // Off-screen point light: one click brings it next to the scene.
  const bringIntoView = (event) => {
    if (event.button !== 0 || !viewRef.current) return
    event.preventDefault()
    event.stopPropagation()
    onChange({ position: pointInView(viewRef.current, frameRef.current) })
  }

  const isPoint = layout.type === 'point'
  const origin = layout.origin
  const offscreen = layout.visible ? layout.offscreen : null
  const iconColor = rgbToHex(light.color ?? [1, 1, 1])

  return (
    <svg
      ref={svgRef}
      className={`light-gizmo ${active ? 'dragging' : ''} ${cameraBusy && !active ? 'camera-busy' : ''}`.trim()}
      data-light-type={layout.visible ? layout.type : undefined}
      aria-hidden="true"
      onPointerMove={moveDrag}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
    >
      <defs>
        <radialGradient id={glowId}>
          <stop offset="0%" stopColor={iconColor} stopOpacity={0.75} />
          <stop offset="45%" stopColor={iconColor} stopOpacity={0.3} />
          <stop offset="100%" stopColor={iconColor} stopOpacity={0} />
        </radialGradient>
      </defs>
      {offscreen && (
        <g className="light-gizmo-offscreen" transform={`translate(${offscreen.x} ${offscreen.y})`}>
          <polygon
            transform={`rotate(${(offscreen.angle * 180) / Math.PI})`}
            points="24,0 15,-7 15,7"
            fill="#fde047" stroke={OUTLINE} strokeWidth={2} strokeLinejoin="round"
          />
          <g transform="scale(0.7)">
            {isPoint ? <PointLightIcon color={iconColor} glowId={glowId} /> : <SunIcon color={iconColor} glowId={glowId} />}
          </g>
          {isPoint ? (
            <circle className="light-gizmo-handle" data-handle="bring" r={16} fill="transparent" onPointerDown={bringIntoView}>
              <title>Light is off-screen. Click to bring it into view</title>
            </circle>
          ) : (
            <circle r={16} fill="transparent"><title>Light is off-screen</title></circle>
          )}
        </g>
      )}
      {layout.visible && !offscreen && (
        <>
          {layout.axes.map((axis) => (
            <g key={axis.id} className={`light-gizmo-axis ${axis.enabled ? '' : 'disabled'}`.trim()}>
              <Arrow
                from={origin}
                to={axis.end}
                color={AXIS_COLORS[axis.id]}
                className={hovered === axis.id || active === axis.id ? 'highlight' : ''}
              />
              <text
                className="light-gizmo-label"
                x={axis.end.x + (axis.end.x - origin.x) * 0.18}
                y={axis.end.y + (axis.end.y - origin.y) * 0.18}
                fill={AXIS_COLORS[axis.id]}
              >
                {AXIS_LABELS[axis.id]}
              </text>
              {axis.enabled && (
                <line
                  {...handleProps(axis.id, `Drag to move the light along ${AXIS_LABELS[axis.id]}`)}
                  x1={origin.x} y1={origin.y} x2={axis.end.x} y2={axis.end.y}
                  stroke="transparent" strokeWidth={16} strokeLinecap="round"
                />
              )}
            </g>
          ))}
          {!isPoint && layout.tip && (
            <g className="light-gizmo-direction">
              <Arrow from={origin} to={layout.tip} color="#fde047" headSize={12} dashed />
              <circle
                {...handleProps('rotate-tip', 'Drag to aim the light')}
                cx={layout.tip.x} cy={layout.tip.y} r={10} fill="transparent"
              />
            </g>
          )}
          <g transform={`translate(${origin.x} ${origin.y})`}>
            {isPoint ? <PointLightIcon color={iconColor} glowId={glowId} /> : <SunIcon color={iconColor} glowId={glowId} />}
            <circle
              {...handleProps(isPoint ? 'free' : 'rotate', isPoint ? 'Drag to move the light' : 'Drag to rotate the light direction')}
              r={isPoint ? 13 : 16} fill="transparent"
            />
          </g>
        </>
      )}
    </svg>
  )
}
