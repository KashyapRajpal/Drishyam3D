# Post-Processing Effects SDK

Screen-space effects for the WebGPU **raster** path. Effects are plain WGSL
fragment shaders whose parameters are declared in comments; the engine parses
them, builds the uniform block, and the UI generates sliders from the same
declaration.

## Architecture

```
renderer.record  ->  offscreen colour (swapchain format)  ->  effect pass 1  ->  ...  ->  swapchain
(mesh | splat)       + mesh depth (depth24plus, sampleable)       (ping-pong)
```

- `scripts/engine/webgpu-scene.js` — in `_renderFrame`, when `renderMode === 'raster'`
  **and** `postChain.isActive(...)`, the renderer's `targetView` is an offscreen
  texture and `PostChain.record` writes the swapchain. Otherwise nothing changes:
  with no effect enabled the original direct path runs, pixel-identical.
  Ray tracing (GPU/CPU) and hybrid shadows never go through post.
- `scripts/engine/post/post-chain.js` — `PostChain`: `setCatalog`, `setStack`,
  `isActive({ hasDepth })`, `record(encoder, {...})`, `destroy()`. Owns ping-pong
  textures (allocated only when a chain has 2+ passes), one uniform buffer per
  pass slot, and one pipeline per effect (compiled lazily; a compile failure is
  logged once and that effect is skipped, never thrown into the frame loop).
  Effects read their input with `textureLoad` (exact texel fetch), so no sampler
  is involved.
- `scripts/engine/post/effect-pragmas.js` — pragma parser and uniform packer.
- `scripts/engine/post/effect-catalog.js` — registry of shipped effects.
- `scripts/engine/post/gaussian.js` — JS references (`gaussianWeights`,
  `linearizeDepth`, `circleOfConfusion`, `MAX_BLUR_RADIUS`) mirrored by the WGSL.
- UI: `ui/src/components/EffectsPanel.jsx`, state helpers in `ui/src/lib/effectStack.js`.

Engine API (`initWebGPUEngine` result):

| Call | Meaning |
| --- | --- |
| `setPostEffects(stack)` | `[{ id, enabled, params: { name: value } }]` in run order |
| `getPostEffectCatalog()` | `[{ id, label, params, passes, requiresDepth }]` |

## Pragma syntax

```wgsl
//! effect Gaussian Blur          label shown in the UI
//! passes 2                      optional, 1-8; multi-pass effects get dir H, V, H, ...
//! requires depth                optional; effect is skipped when no depth is available
//! param radius int   4   0 32   param <name> <float|int|bool> <default> [min] [max] [step]
//! param sigma  float 2.0 0.0 16.0 0.1
```

Errors (unknown type, non-numeric value, `min > max`, duplicate or reserved
name, non-integer int) throw with the line number. Defaults are clamped into
`[min, max]`. Int and bool sliders use step 1.

## Uniform layout

Every effect declares a `struct Params` bound at `@group(0) @binding(0)`:

```wgsl
struct Params {
    texel : vec4<f32>,   // (1/width, 1/height, passDirX, passDirY)
    clip  : vec4<f32>,   // (near, far, width, height)
    radius : f32,        // then one f32 per //! param, in pragma order
    sigma : f32,
}
```

`packEffectParams` writes the 8-float header, then each param in pragma order,
padded to a multiple of 16 bytes (WGSL rounds the struct up the same way).
**int and bool are stored as f32** so the whole struct is homogeneous: no mixed
alignment rules to keep in sync between JS and WGSL; the shader casts where it
needs an integer. A Jest test reads every shipped `.wgsl` and asserts the struct
field names, order and types equal the parsed pragmas. Bindings: `1` = scene
colour (`texture_2d<f32>`), `2` = depth (`texture_depth_2d`, only for effects
that `requires depth` — with `layout: 'auto'` unused bindings must not be bound).

## Authoring an effect

1. Add `assets/shaders/post-<name>.wgsl` with the pragmas, `struct Params` and an `fs_main`
   (no `vs_main`: `fullscreen-triangle.wgsl` is appended by `composeWgsl` in the facade) reading `textureLoad(srcTex, coords, 0)` at `@builtin(position)`.
2. Add `{ id, source: 'post<Name>Wgsl', fallbackLabel }` to `SHIPPED_EFFECTS` in
   `effect-catalog.js`, import the file with `?raw` in `ui/src/App.jsx` and add it
   to `shaderSources`.
3. Offer the id in `ui/src/scene-features.js` (`postEffects`) for the scenes where it works.
4. Put non-trivial math in `gaussian.js` first with Jest tests, and add a test
   asserting shared constants match the WGSL.

## Shipped effects

- **Gaussian Blur** (`post-blur.wgsl`) — separable, horizontal then vertical.
  `radius` (px, max `MAX_BLUR_RADIUS` = 32, asserted equal in JS and WGSL) and
  `sigma`. `radius == 0` or `sigma == 0` is an *exact* copy (no weight arithmetic);
  the `fx-identity-front` visual case uses that to prove the offscreen path is lossless.
  The one-sided kernel weights are computed in JS (`gaussianHalfWeightsInto`, built on
  `gaussianWeights`) when `radius`/`sigma` change and uploaded after the params as a
  `derived` uniform block (`array<vec4<f32>, 9>`), so the shader does no `exp` per tap.
- **Depth of Field** (`post-dof.wgsl`) — single-pass gather of 32 golden-angle taps.
  `circleOfConfusion` is 0 inside `focusRange` of `focusDistance` and grows by
  `aperture` pixels per unit of defocus up to `maxRadius`. A tap only contributes
  if its own CoC reaches the centre pixel, which stops sharp foreground edges
  smearing into the background.

## Depth source decision

Only the **mesh renderer** produces depth: its `depth24plus` target now also has
`TEXTURE_BINDING` usage and is exposed via `MeshRenderer.getDepthView()`, sampled
as `texture_depth_2d` with `textureLoad`. The stored value is the perspective
matrix's NDC z unchanged — `createPerspectiveMatrix` is the OpenGL form (clip z
in [-1, 1]), so `linearizeDepth(d) = 2nf / ((f + n) - d(f - n))`, with `near`/`far`
passed in the uniform header.

**Splats produce no depth, so DoF is unavailable for them.** Splats are
alpha-blended translucent Gaussians; there is no single depth per pixel without
an extra expected-depth (alpha-weighted mean) pass. The chain therefore skips any
`requires depth` effect when `depthView` is null (never crashes), and
`scene-features.js` offers splats `['blur']` only so the option is hidden.

*Future:* add an expected-depth accumulation to both splat renderers (the tile
renderer already accumulates per-pixel in f32) written to an `r32float` target,
then expose it through the same `depthView` slot — DoF would work unchanged once
its sample is a plain `textureLoad` of linear depth.

## Limitations

- Raster mode, WebGPU only. Ray tracing and hybrid shadows are not post-processed.
- The stack is a flat list of full-resolution passes; there is no per-effect
  resolution scaling and no GPU timing for the post passes.
- Effects shipped with the app only; user-authored effects are not yet loadable
  from the editor (steps above are a code change).
- DoF is a gather approximation: no bokeh shape, and translucent surfaces use the
  depth of whatever the mesh renderer wrote.
