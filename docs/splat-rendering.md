# 3D Gaussian Splatting — Rendering Implementation

Developer reference for how Drishyam3D renders 3D Gaussian Splatting (3DGS) scenes on the
WebGPU backend. Two renderers ship: the default **instanced** sort-then-rasterize path, described
first, and the **[compute tile renderer](#compute-tile-renderer)**. The data model, math and public
API are shared. **[What's next](#whats-next)** lists what remains.

> Splatting is **WebGPU-only**. The WebGL backend has no splat path — `loadSplats` is absent
> and the UI greys out the action under WebGL.

---

## Pipeline overview

The instanced renderer (the default) is **sort-then-rasterize**: every frame, a compute pass sorts all splats
back-to-front by view depth, then a raster pass draws each splat as an instanced billboard quad
with hardware premultiplied-alpha blending.

```mermaid
flowchart TD
    A[".ply file (ArrayBuffer)"] -->|parsePly| B["typed arrays:<br/>positions, colors, opacities,<br/>scales, rotations, shCoeffs"]
    B -->|packSplats| C["packed Splat buffer<br/>(64 B/splat, covariance precomputed)"]
    B -->|packShCoeffs| D["SH coeff buffer<br/>(non-DC, coefficient-major)"]
    C --> E["GPU storage buffers"]
    D --> E

    subgraph frame ["Per frame (SplatRenderer.record)"]
      E --> F["compute_keys:<br/>view-space depth key per splat"]
      F --> G["encode_keys → 4 × radix passes<br/>(histogram, scan, scatter):<br/>sort indices back-to-front"]
      G --> H["render pass:<br/>draw(4, count) instanced quads"]
      H --> I["premultiplied alpha blend<br/>→ swapchain"]
    end
```

The **data → GPU boundary** is deliberate: [ply-loader.js](../scripts/engine/ply-loader.js) and
`packSplats`/`packShCoeffs` in [splat-helpers.js](../scripts/engine/splat-helpers.js) are pure
(no GPU), which keeps them unit-testable and is the seam a future WASM loader could replace.

### Per-frame passes

1. **`compute_keys`** — writes a view-space depth key per splat and seeds `indices[i] = i`.
2. **Radix sort** — `encode_keys` converts the keys to order-preserving `u32`, then four 8-bit LSD
   passes (`histogram` → `scan_hist` → `scatter`) sort the index array back-to-front. See
   [Sorting](#sorting).
3. **Render pass** — `draw(4, count)`: a 4-vertex triangle-strip quad per splat *instance*. The
   vertex shader projects the splat to a screen-space ellipse and expands the quad to cover it;
   the fragment shader evaluates the Gaussian falloff and outputs premultiplied color. Depth test
   is **off** — ordering comes entirely from the sort.

A **debug "points" mode** bypasses the sort/blend entirely and draws one point per splat center,
for validating parsing and projection in isolation.

---

## Data model

### Parsed arrays (`parsePly`)

A standard 3DGS `.ply` stores per Gaussian: position, `f_dc_*` (SH degree-0 color), optional
`f_rest_*` (higher SH), `opacity` (logit), `scale_*` (log), and `rot_*` (quaternion).
`parsePly` applies the activations on load — `sigmoid(opacity)`, `exp(scale)`, normalized
quaternion, color `= 0.5 + SH_C0·f_dc` — and **flips Y** (`y → -y`) to match the engine's
coordinate convention.

### Packed `Splat` buffer (64 bytes/splat)

`packSplats` interleaves each splat into 16 floats and **precomputes the 3D covariance**
`Σ = R·S·Sᵀ·Rᵀ` (upper triangle) so the vertex shader only projects it, never rebuilds it:

| floats | field | notes |
|--------|-------|-------|
| `[0..2]` | position xyz | `[3]` normal x |
| `[4..6]` | color rgb | `[7]` opacity |
| `[8..10]` | covariance σxx, σxy, σxz | `[11]` normal y |
| `[12..14]` | covariance σyy, σyz, σzz | `[15]` normal z |

The 64-byte stride is intentional: the **sort only reads position**, so keeping the struct small
keeps the sort cache-friendly.

The three former pad floats hold the per-splat normal used for relighting (next section).

### SH coefficient buffer (separate)

Non-DC SH lives in its **own** storage buffer, kept out of the 64-byte struct so the depth sort
stays lean. Two distinct numbers govern it — conflating them is a real bug (see
[Spherical harmonics](#spherical-harmonics-view-dependent-color)):

- **stride** (`shCoeffCount(fileDegree)`) — coefficients per splat actually *stored*, fixed by
  the file. Degree 3 = 15 per channel.
- **display degree** (`shDegree`) — how many the shader *evaluates*, clamped by the UI.

`fitShDegree` degrades the stored degree if the buffer would exceed
`maxStorageBufferBindingSize` (degree 3 = 180 B/splat, so scenes past ~745k splats step down on
a 128 MB limit). File data is channel-major (`f_rest_0..14`=R, `15..29`=G, `30..44`=B) and
re-interleaved to **coefficient-major rgb triples** so the shader reads one vec3 per coefficient.

---

## Math

### EWA projection (`vs_main`)

Each splat's 3D covariance is projected to a screen-space 2D **conic** via the EWA splatting
approximation:

1. Transform the center to view space; reject if behind the camera (`w ≤ 0`).
2. Build the perspective **Jacobian** `J` at the center (pixel focal lengths from the projection
   matrix diagonal).
3. `T = W·J` where `W` is the view rotation (upper-left 3×3, transposed).
4. `Σ₂ᴅ = Tᵀ·Σ₃ᴅ·T` — the 2×2 screen covariance.
5. Add a **low-pass AA filter** (`+0.1` on the diagonal) so sub-pixel splats stay visible without
   over-blurring.
6. Eigen-decompose `Σ₂ᴅ` into major/minor axes (clamped to 512 px) to size the billboard quad.

### Gaussian falloff (`fs_main`)

The quad corners span `[-2, 2]` (≈2σ). The fragment evaluates `exp(-dot(local, local))` × opacity,
discards below ~1/255, and returns **premultiplied** `(rgb·α, α)` — matching the blend state
`src = one, dst = one-minus-src-alpha`.

### Spherical harmonics (view-dependent color)

`evalSh` in [splat.wgsl](../assets/shaders/splat.wgsl) evaluates real-SH degrees 1–3 against the
normalized view direction `normalize(center − camPos)` and adds the result to the DC color,
clamped to non-negative (per 3DGS). The offset into the SH buffer uses **`shStride`** (the stored
count), while the number of terms evaluated uses **`shDegree`** (the display count).

> **Two correctness traps, both load-bearing:**
> 1. **Y-flip sign correction.** `parsePly` mirrors the scene about Y, but SH coefficients are fit
>    in the original space. Basis functions odd in y must have their coefficients negated —
>    per-channel indices `{0, 3, 4, 8, 9, 10}` — or colors shade wrong as the camera orbits.
> 2. **Stride vs degree.** The buffer is packed at the *file's* degree; the UI can clamp the
>    *displayed* degree. Deriving the buffer offset from the displayed degree misaligns every read
>    and renders garbage at degrees 1–2 while degree 3 still looks correct (there the two numbers
>    coincide). Keep `shStride` and `shDegree` separate.
>
> Neither is catchable by unit tests alone — the second was found only by diffing rendered frames
> and checking that each degree converges monotonically toward full-quality degree 3.

---

## Approximate relighting

Any capture can be relit approximately, with no special file format. A trained gaussian is
usually a flat disc on the surface it reconstructs, so its **shortest scale axis** approximates
the surface normal. `packSplats` derives it once at load (in the splat worker, after the Y flip
and normalisation, so it respects orientation; flipping re-packs) and stores it in the three pad
floats of the packed struct: no extra buffer, no bind-group change.

Shading is per splat, in both renderers, on the SH-evaluated colour:

```
lit = saturate(albedo × (ambient + radiance × max(0, n·l) × attenuation))
out = mix(albedo, lit, amount)
```

with one directional or point light (point falloff `1/max(d², 1)`, as in the hybrid shadow
light). The normal is flipped to face the camera, since a disc has no front.

Limits: the "albedo" still contains the capture's **baked lighting**, so relighting adds to it
rather than replacing it, and there are no shadows. Normals from the flattest axis are noisy on
fuzzy or isotropic splats.

The **Normals** debug view shows `n·0.5 + 0.5` as colour (instanced `debug 'normals'`; tile debug
code 2, which composites like a normal image). When relight is off (`amount <= 0`, not in the
normals view) `relightSplat` returns the colour bit-exactly unchanged, so the default image is
identical to before.

Code: [splat-relight.js](../scripts/engine/splat-relight.js) (JS reference, `shadeSplat`) and
[splat-relight.wgsl](../assets/shaders/splat-relight.wgsl), appended to both splat shaders by
`withSplatSh()`. The relight uniform is the last field of `RenderParams` (offset 160) and
`TileParams` (offset 192).

## Sorting

The depth sort is an **LSD radix sort** (4 × 8-bit passes over the 32-bit depth key), split
between two files:

- **`compute_keys`** in [splat-sort.wgsl](../assets/shaders/splat-sort.wgsl) — `key = viewPos.z`
  (negative in front). Ascending sort ⇒ most-negative (farthest) first ⇒ correct back-to-front
  draw order. Padding entries (up to the next `BLOCK` multiple) get `key = 3e38` so they sink past
  the real count and are never drawn. It also seeds `indices[i] = i`.
- **Radix passes** in [splat-radix-sort.wgsl](../assets/shaders/splat-radix-sort.wgsl), driven by
  [ordering/radix-backend.js](../scripts/engine/ordering/radix-backend.js) (`RadixSortBackend`):
  1. **`encode_keys`** — maps each `f32` key to an order-preserving `u32` (`orderable()`: flip the
     sign bit for positives, invert all bits for negatives). Ascending `u32` order then equals
     ascending depth order, and `FAR_KEY` maps near `0xFFFFFFFF`, so culled and padding entries
     sink to the end.
  2. **Four passes**, one per key byte. Each pass runs **`histogram`** (256 digit counts per
     4096-element block, written digit-major), **`scan_hist`** (one workgroup computes the
     exclusive prefix sum of the whole histogram matrix) and **`scatter`** (each element goes to
     `base[digit][block]` plus its stable rank within the block, found with a per-digit ballot).
     Stability is what makes the LSD passes compose.

The Reduction axis hooks in between `compute_keys` and `encode_keys`: `Culled` sinks off-frustum
keys to `FAR_KEY` and writes the visible count to an indirect-draw buffer.

**Dispatches:** `compute_keys` and `encode_keys` plus 4 × 3 radix dispatches. The 13 dispatches
after `compute_keys` share one compute pass and one `sort` GPU timestamp span.

**Buffers and parity:** the key and index buffers each hold two halves for ping-pong, and each pass
reads one half and writes the other. Four passes is an even count, so the sorted indices land back
in half 0, which the render bind group binds at offset 0. All four passes always run; skipping any
would leave the result in the wrong half.

**Cost profile:** **O(N)** work over the real splat count (padded only to a 4096-element block), in
a fixed number of dispatches. The sort is exact and deterministic, and equal keys keep their input
order. The earlier bitonic sort (O(N log²N) over a power-of-two padded array) was removed on
2026-11-17. Radix is now the only splat depth sort. Benchmarks are in
[splat-radix-sort.md](splat-radix-sort.md#results).

---

## File map + public API

| File | Role |
|------|------|
| [ply-loader.js](../scripts/engine/ply-loader.js) | Pure binary `.ply` parser → typed arrays, activations, SH, Y-flip |
| [splat-helpers.js](../scripts/engine/splat-helpers.js) | Pure packing (`packSplats`, `packShCoeffs`, `fitShDegree`) + GPU resource/pipeline builders |
| [renderers/splat-renderer.js](../scripts/engine/renderers/splat-renderer.js) | `SplatRenderer` — owns sort + blend pipelines, bind groups, per-frame record |
| [assets/shaders/splat.wgsl](../assets/shaders/splat.wgsl) | EWA projection + Gaussian falloff + SH eval; debug-points entry points |
| [assets/shaders/splat-sort.wgsl](../assets/shaders/splat-sort.wgsl) | Depth-key generation (`compute_keys`), shared with the radix sort |
| [assets/shaders/splat-radix-sort.wgsl](../assets/shaders/splat-radix-sort.wgsl) | Instanced depth sort: `encode_keys`, `histogram`, `scan_hist`, `scatter` (4 × 8-bit LSD) |
| [ordering/radix-backend.js](../scripts/engine/ordering/radix-backend.js) | `RadixSortBackend` — owns the instanced sort buffers and records the sort passes |
| [renderers/splat-tile-renderer.js](../scripts/engine/renderers/splat-tile-renderer.js) | `SplatTileRenderer` — compute tile renderer: owns the bin, sort, range and composite passes |
| [assets/shaders/splat-tile-render.wgsl](../assets/shaders/splat-tile-render.wgsl) | Tile preprocess, scan, duplicate, ranges and composite entry points |
| [tile-binning.js](../scripts/engine/tile-binning.js) | Pure JS reference for tile footprints, keys and list capacity (unit-tested) |
| [tile-density.js](../scripts/engine/tile-density.js) | Tile Density colormap, legend ticks and count summary |
| [ordering/tile-key-sort.js](../scripts/engine/ordering/tile-key-sort.js) | GPU 4-pass radix sort of the tile key list |
| [webgpu-facade.js](../scripts/engine/webgpu-facade.js) | `loadSplats`, `setSplatDebugMode`, `setSplatShDegree`, `getStats` |
| [webgpu-scene.js](../scripts/engine/webgpu-scene.js) | Renderer registry, per-frame `frame` object, RAF loop |

### Facade API

- **`loadSplats(arrayBuffer)`** → parses, packs, negotiates SH degree against device limits,
  creates the storage + SH buffers, and loads the splat drawable. Returns
  `{ kind:'splat', storageBuffer, shBuffer, shDegree, count, bounds }`.
- **`setSplatDebugMode('off' | 'points')`** → toggles the debug points view.
- **`setSplatShDegree(0..3)`** → clamps the evaluated SH degree (0 = flat DC color) for A/B'ing
  view-dependent shading.
- **`getStats()`** → `{ backend, fps, frameMs, drawableKind, splatCount, ... }` for the overlay.

### UI (Settings menu, splat loaded)

- **Splat Debug:** Off | Points
- **SH Degree:** 0 (flat) | 1 | 2 | 3
- **Show Stats** (global) — FPS + splat count overlay.

---

## Known limitations

These are structural to the instanced sort-then-rasterize path. The
[compute tile renderer](#compute-tile-renderer) addresses items 1–3:

1. **Global, not per-pixel, ordering.** A single global depth sort is only *approximately* correct
   where splats overlap a pixel in a different order than their global order — subtle blend errors.
2. **Overdraw with no early-out.** Every splat rasterizes and blends its full quad; a saturated
   pixel keeps accumulating occluded splats it can't see.
3. **Sort cost.** The instanced path re-sorts every splat each frame; even the O(N) radix sort is a
   large share of the frame at scale, and there's no per-tile locality.
4. **No splat + triangle mixing** in one scene (the splat pass runs with depth off).

---

---

## Compute tile renderer

The compute tile renderer (Kerbl et al. 2023) is a second `Renderer` for `kind:'splat'`, chosen
from the splat renderer menu (**Tile**; also *Splat Renderer: Tile-Based Compute* in the command
palette). It lives in [renderers/splat-tile-renderer.js](../scripts/engine/renderers/splat-tile-renderer.js)
and [splat-tile-render.wgsl](../assets/shaders/splat-tile-render.wgsl). The screen is split into
**16×16-pixel tiles** (`TILE_SIZE = 16` in [tile-binning.js](../scripts/engine/tile-binning.js),
`const TILE : u32 = 16u` in the shader). Each frame, every splat is duplicated into the tiles it
overlaps, the `(tile, depth)` list is sorted on the GPU, and each tile blends only its own run. The
CPU never waits on a readback mid-frame.

### Passes

Dispatched in this order, each with the workgroup shape shown:

| Pass | Entry point(s) | Dispatch | Work |
|---|---|---|---|
| preprocess | `cs_preprocess` | one thread per splat, `@workgroup_size(256)` | Projects the splat to a 48-byte `Projected` record (centre, conic, `cutoff2`, depth, SH colour). Culls splats that are behind the camera, degenerate, below the alpha cut, or off-screen. |
| scan | `cs_scan_local`, `cs_scan_blocks`, `cs_scan_add` | 256 splats per block | Exclusive prefix scan of each splat's tile count. `cs_scan_blocks` scans the block sums in one workgroup, then writes the list total, the radix block count, the radix params and the indirect dispatch sizes into GPU buffers. |
| duplicate | `cs_duplicate` | one thread per splat | Writes one `(tile << depthBits) \| depthKey` key and the splat index for each tile the splat overlaps, into the slots its scan assigned. |
| padding | `cs_fill_padding` | `LIST_BLOCK / 256` = 16 workgroups | Writes `SENTINEL_KEY` (`0xFFFFFFFF`) into the slots between the real total and the padded length, so unused slots sort past every real tile. |
| radix sort | `histogram` → `scan` → `scatter`, × `RADIX_PASSES` (4) | `histogram` and `scatter` indirect, `scan` one workgroup | Four 8-bit LSD passes over the key list, using the same stable scatter as the instanced radix sort ([splat-radix-sort.md](splat-radix-sort.md)). |
| ranges | `cs_tile_ranges` | indirect, 256 entries per workgroup | For each sorted entry where the tile id changes, writes the tile's `[start, end)` into `tileRanges`. |
| composite | `cs_composite` | one `@workgroup_size(16, 16)` workgroup per tile | Blends the tile's run front-to-back into an `rgba8unorm` storage texture. |
| blit | fullscreen triangle | render pass | Copies the storage texture to the swapchain. |

The SH colour is evaluated in preprocess with the same `evalSh` as the instanced path, shared via
`splat-sh.wgsl` and `withSplatSh()` in [splat-helpers.js](../scripts/engine/splat-helpers.js).

### Key layout

Each key is 32 bits: `[ tile id | depth bits ]`.

- `tileBits = max(1, ceil(log2(tileCount + 1)))` and `depthBits = 32 - tileBits`
  (`tileBitsFor` in `tile-binning.js`). The tile id takes the high bits, so an ascending sort
  groups each tile's entries together. Because `2^tileBits > tileCount`, the all-ones id never
  names a real tile, which is what makes `SENTINEL_KEY` safe. At 1920×1080 (8,160 tiles) that is
  13 + 19 bits; at 800×600 (1,900 tiles), 11 + 21.
- `depthKey(d) = bitcast<u32>(max(d, 0)) >> (31 - depthBits)` keeps the top `depthBits` of the
  positive float's bit pattern. Positive floats order like their bits, so no near/far range is
  needed. Precision is relative: with 19 depth bits there are 11 mantissa bits (about 0.05%), so
  depths closer than that tie.
- Within a tile the sort is front-to-back, the order the composite needs. Ties keep their input
  order, because the radix scatter is stable.

### Footprint and cutoffs

- A splat whose opacity is below `MIN_ALPHA` (1/255, `0.00392`) is culled.
- `cutoff2 = min(4, log(opacity / MIN_ALPHA)) + CUTOFF_MARGIN`, with `CUTOFF_MARGIN = 0.01`. This
  is the squared quad-local radius past which the splat's alpha falls under the cut. The `4` is the
  quad edge, `|local| ≤ 2`, so faint splats get a smaller footprint than opaque ones.
- A tile gets an entry only if some pixel centre in it has `r² ≤ cutoff2`. The test is exact: the
  conic's minimum over the tile's rectangle is compared with `cutoff2` (`tileOverlaps`, mirrored in
  `tile-binning.js`). Candidate tiles come from the footprint's bounding box first. The margin keeps
  binning conservative, and the composite still tests each pixel exactly.

### Composite

- The tile's 256 threads load its run cooperatively, 256 entries per batch (`TILE_PIXELS`), into
  workgroup arrays.
- Per pixel: `power = -r²`. Skip if `power < -4` or if `alpha < MIN_ALPHA`. Otherwise
  `color += T · alpha · rgb` and `T *= 1 - alpha`.
- A pixel is done once `T < T_EPSILON` (`0.0001`). The workgroup leaves the batch loop once all 256
  pixels are done. Pixels outside the canvas count as done from the start. The background is black.
- An inverted range (`end < start`) reads as empty instead of wrapping to a huge batch count.

### Key-list capacity

- The initial capacity is `initialCapacity(count)`: `max(count × INITIAL_ENTRIES_PER_SPLAT, 64 Ki)` (4 per splat), aligned to
  `LIST_BLOCK` (4096) and clamped to `maxCapacity`. The clamp is what one storage binding holds
  (8 bytes per slot per binding, 16 bytes per slot in all). The measurements behind the
  multiplier are in the comment on `INITIAL_ENTRIES_PER_SPLAT`.
- The needed length is read back asynchronously, at most every 250 ms and one frame late. When it
  exceeds 90% of capacity, the list is reallocated to the next power of two at or above 1.5× the
  need, clamped and aligned. Lists never shrink.
- A frame whose list overflows drops the excess entries and reports it in the stats
  (`listStats.overflow`) rather than stalling.

### Tile Density debug view

Debug mode `tile-density` (`DEBUG_TILE_DENSITY = 1`) replaces the image with a heatmap of each
tile's list length. The scale is log2 from 0 to 2^16 (`DENSITY_LOG2_MAX = 16`), coloured with the
turbo colormap that [tile-density.js](../scripts/engine/tile-density.js) mirrors for the legend.
Empty tiles are black, and each tile's top and left edge is darkened to 0.55× so the grid shows.
This mode never early-exits, since it needs each tile's full list length. The counts are written to
`tileCounts` and read back for the legend and the stats overlay (max, mean, total).

### Stats

GPU timings are recorded per pass group: `preprocess`, `bin`, `radix`, `ranges` and `composite`.
The stats overlay also shows list usage (entries needed, capacity, overflow).

### Limits

- Depth precision (above): near-equal depths tie and keep input order.
- The list is capped at one storage binding. A frame that needs more drops entries until the list
  grows, and it can grow only up to that cap.
- The Sort and Reduction axes do not apply in Tile mode. The tile renderer uses its own radix sort
  (`TileKeySort`), and the instanced path's sort is radix-only.

---

## What's next

The compute tile renderer above is shipped. What remains:

1. **Scenes past one storage binding.** The key list is capped at `maxCapacity`, and growth lags a
   frame behind the need. Lifting the cap needs chunked key lists, a design change rather than a
   patch.
2. **Ordering module for Tile mode.** The pluggable ordering design in
   **[splat-ordering.md](splat-ordering.md)** (grid and LOD backends, and their milestones) is
   written for the instanced path and is not applied to the tile renderer.

Other roadmap items (independent): `.splat`/compressed format loading; sort-skip on small camera
deltas; and Phase 3c ray tracing (software compute first, hardware behind capability detection).
