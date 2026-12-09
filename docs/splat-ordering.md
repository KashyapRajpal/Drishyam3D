# 3D Gaussian Splatting — Ordering Strategies (design)

> **Update 2026-11-17:** Bitonic was removed. **Radix is the only splat depth sort.** The Sort axis,
> the `setSplatSort` API and `bitonic-backend.js` are gone, and `splat-sort.wgsl` keeps only
> `compute_keys`. The live matrix is **Reduction (None · Culled) × Radix**. The Bitonic sections,
> the oracle-based checks and the Sort-axis UI below are kept as history. Where they describe
> steps that no longer apply, they are marked as historical.

Design doc for a **pluggable, matrix-style ordering module** that lets Drishyam3D combine several
splat-ordering algorithms at runtime and score them head-to-head — a "sort shootout." It captures
the three-axis architecture, the backends on each axis, the measurement harness, the milestone
sequencing, and the resolved design decisions.

> **Status:** milestones **A**, **B** and **C** are implemented (the `SortBackend`/`ReductionStage`
> modules, `None` + `Culled` reduction, `Radix` sort, the matrix UI, GPU timing). Bitonic, which was
> the sort in milestones A and B, was removed on 2026-11-17. D (coarse) and E (LOD) remain planned.
> See [Milestone sequencing](#milestone-sequencing) for what's live.

Companion to **[splat-rendering.md](splat-rendering.md)**, which documents the *current*
sort-then-rasterize pipeline. Read that first — this doc assumes its data model (the 64-byte
`Splat` struct, the separate SH buffer) and the radix sort it now uses.

> Scope note: this is **WebGPU-only**, like all splat work. The WebGL backend has no splat path.

---

## Why ordering is the interesting problem

Splats are blended, not depth-tested, so **draw order is the image**. The renderer
re-sorts every splat by **view-space depth**, back-to-front, **every frame**
([splat-sort.wgsl](../assets/shaders/splat-sort.wgsl) keys,
[splat-radix-sort.wgsl](../assets/shaders/splat-radix-sort.wgsl) sort) because the order changes the
instant the camera rotates. The sort dominates the frame at scale — the whole motivation for both
the tile renderer and this ordering work. (The bitonic sort it replaced was `O(N log²N)`.)
The instanced renderer skips the keys/reduction/sort dispatches on a frame whose view and
projection are bit-identical (`Object.is` per element) to the last sorted frame for the same
drawable and reduction, reusing the index buffer and indirect args already on the GPU
(`SplatRenderer._orderFor`; `invalidateOrder()` forces a re-sort).

### The trap: a spatial structure is not a sorted order

The intuitive idea "build a BVH/octree and sort with it" collides with one fact:

> **Depth order is view-dependent; a spatial partition is view-independent.**

A BVH/octree/grid is built once in **world space**. It cannot *be* the per-frame depth order —
you still evaluate it against the current camera each frame. So a spatial structure never drops in
as a faster *exact* sort. What it buys you is three separable things: **culling** (smaller N,
exact), **coarse ordering** (approximate, exploits frame coherence), and **LOD** (much smaller N,
merged Gaussians). Those are exactly the **Reduction** axis below.

---

## Architecture: three orthogonal axes

The core realization: "how to order" is not one choice but **three independent ones** that compose
into a matrix. Any cell of the matrix is a valid, measurable configuration.

| Axis | Options | What it decides |
|---|---|---|
| **Reduction** | None · Culled · Coarse · LOD | how the splat *set* is reduced / pre-ordered before sorting |
| **Sort** | Radix (Bitonic removed 2026-11-17) | the exact sort primitive over depth keys |
| **Render** | Instanced · Tiled | how the ordered splats are rasterized |

The live matrix is Reduction × Radix, with Instanced as the default render path. `None + Radix +
Instanced` is the default renderer. The Sort axis now has a single live backend, so it is no longer
a choice. Planned Reduction backends (Coarse, LOD) would add rows to the matrix.

```mermaid
flowchart LR
    D["Splat + SH buffers"] --> RED
    CAM["frame camera"] --> RED
    subgraph RED ["Reduction (axis 1)"]
      direction TB
      N["None"] -.-> C["Culled"] -.-> CO["Coarse"] -.-> L["LOD"]
    end
    RED -->|"indices + count (+ key hints)"| SORT
    subgraph SORT ["Sort (axis 2)"]
      direction TB
      RX["Radix"]
    end
    SORT -->|"ordered index buffer"| REN
    subgraph REN ["Render (axis 3)"]
      direction TB
      I["Instanced blend"] -.-> T["Tiled composite"]
    end
    REN --> IMG["swapchain"]
```

### The composition contract

Two small interfaces, composed by the renderer:

```js
// scripts/engine/ordering/  (A/B as implemented; Coarse key-hints land in D)

class ReductionStage {              // axis 1
  prepare(drawable) {}              // per-scene setup — build grid/octree at load
  maskKeys(frame, ctx)              // sort hook: reject culled splats' keys, return
                                    //   indirect draw args (or null = passthrough)
}

class SortBackend {                 // axis 2 — owns the index + key buffers
  prepare(drawable) {}
  run(frame, drawable, reduction)   // → { indexBuffer, count, indirect }
}
```

- **Reduction** hooks into the sort via `maskKeys`, which runs *after* the keys are written and
  *before* the sort steps. `Culled` sinks off-frustum splats' keys past the visible set and returns
  an **indirect draw-args** buffer so the renderer draws only survivors; `None` is a no-op. (The
  `Coarse` **key-hint** path — cell rank as the high key bits — is planned for milestone D.)
- **Sort** owns the index/key buffers; `run()` records `compute_keys` → the reduction's `maskKeys`
  hook → the sort steps, returning the ordered index buffer + optional indirect args. `Radix` is
  exact.
- The renderer (**instanced** or **tiled**) draws the ordered index buffer — `draw(4, count)`, or
  `drawIndirect` when a reduction supplied indirect args.

On the **tiled** path the composition is the same upstream (reduction feeds the preprocess pass
fewer splats). The tile pipeline has its own global `(tile, depth)` radix sort (`TileKeySort`),
which is not on the Sort axis.
This is why the two families stay orthogonal: reduction changes *which* splats, sort changes *how
they're ordered*, render changes *how they're drawn*.

---

## Axis 1 — Reduction backends

### None

Passthrough: `indices[i] = i`, `count = N`. Exact. Establishes the baseline and keeps the sort
usable with no spatial structure.

### Culled

Build a spatial structure over splat centers **once at load** (the scene is static — a one-time
cost seeded from `parsed.bounds` = `{center, radius}`). Per frame, a compute pass tests each node's
AABB against the view frustum and **compacts** surviving splat indices (atomic append). Output is
**exact** — culling never reorders visible splats — and `count` drops to the visible set. Highest
safe win; composes with both render modes.

> **Decision — prototype both structures.** Milestone B builds **both a uniform grid** (linear/
> Morton cell index; simple GPU build) **and a loose octree** (tighter nodes on clustered scenes),
> measures cull-throughput (survivors culled per ms) on the test scene, and keeps the winner. The
> grid doubles as the `Coarse` backend's structure regardless of the outcome.

> **Decision — indirect draw for the survivor count.** The survivor count is data-dependent and
> unknown on the CPU. The cull writes the instance count into an **indirect-args buffer** that
> `drawIndirect` consumes on-GPU — **no per-frame GPU→CPU stall**. (Counter-readback was rejected:
> it stalls the pipeline every frame.)

### Coarse (approximate)

Assign each splat to a **uniform grid cell** at load. Per frame: compute each cell's centroid depth
and sort the (few-thousand) **cells** — a tiny sort. Each splat's key becomes
`(cellRank << k) | intraDepth` (the `cellRank` is the **key hint** passed to the Sort axis). Because
cells are pre-ranked, the low bits barely matter. **Approximate**: splats near a cell boundary can
blend in the wrong order, visible as **popping** when a cell flips rank. The win comes from
**temporal coherence** — skip re-sorting cells whose relative order didn't change between frames.
Correctness of this backend is policed by the radix reference and the golden images (see
[Measurement harness](#measurement-harness--the-which-is-best-part)).

### LOD (approximate, separate milestone)

Merge distant splats into representative Gaussians via a built hierarchy with a screen-space error
metric (Kerbl et al. 2024, *A Hierarchical 3DGS Representation*). Per frame, cut the hierarchy by
projected error and render the cut — far geometry collapses to a handful of merged splats, so `N`
drops massively on large scenes. **Weeks of work, not a toggle**: merge math, error metric, quality
tuning. It gets a matrix slot from day one but is implemented last, on its own track.

---

## Axis 2 — Sort backends

### Bitonic (removed 2026-11-17, historical)

This was the original sort, wrapped unchanged: `compute_keys` (key = `viewPos.z`) then `O(log²N)`
`bitonic_step` dispatches over a `nextPow2`-padded index array. It was exact and deterministic, so it
served as the **correctness oracle** while Radix was built. It has been removed. The
`bitonic-backend.js` module, the `bitonic_step` entry point and the Sort-axis option are gone.

### Radix (the only sort)

4×8-bit LSD radix over the 32-bit depth key: histogram → prefix-scan → scatter, four passes. `O(N)`
work, no `log²N` blowup, no power-of-two padding waste. Exact, and stable across passes. Reuses
`splat-radix-sort.wgsl` from the tile renderer, which is why it landed with **tile step 4** (shipped).

---

## Axis 3 — Render backends

Already implemented and documented in [splat-rendering.md](splat-rendering.md): **Instanced**
(billboarded quads, `SplatRenderer`) and **Tiled** (compute compositor, `SplatTileRenderer`, in
progress). This axis is unchanged by the ordering work — it just consumes the ordered index buffer.
The matrix folds the existing `setSplatRenderMode` toggle in as its third row.

---

## Measurement harness — the "which is best" part

A shootout is only useful if it scores both **speed** and **correctness**.

### Speed — GPU timestamps

Wrap each Reduction and Sort pass in a **timestamp-query** pair (feature-gated on `timestamp-query`;
CPU `performance.now()` around submit as the fallback — the same real-frame-time plumbing already in
[webgpu-scene.js](../scripts/engine/webgpu-scene.js)). Surface it in the Stats overlay as
`sort: X.X ms` (and optionally `reduce: X.X ms`). Combined with the existing fps line, toggling a
matrix cell gives a same-scene A/B instantly.

### Correctness — reference and goldens

With Bitonic removed, the exact reference is the plain-JS radix oracle
([radix-reference.js](../scripts/engine/ordering/radix-reference.js), unit-tested in
[radix-sort.test.js](../__tests__/radix-sort.test.js)). The shader mirrors it. Exact cells (None/Culled
× Radix) are checked against the visual golden images, which were captured from the Bitonic sort and
are kept as-is. The radix sort matched them pixel-for-pixel when it was added.

*Historical (pre-removal):* the **"vs oracle"** debug mode ran the candidate configuration *and*
the Bitonic oracle and reported the gap. Its design is kept below for reference:

- **Order inversions** — count adjacent pairs whose relative order disagrees with the oracle (cheap
  in-GPU reduction). Zero ⇒ exact (radix, culled); nonzero ⇒ approximate (coarse, lod).
- **Pixel diff** — reuse the offline screenshot-diff harness from the SH verification (Vite `/@fs`
  fetch → stub picker → screenshot → PIL diff over the viewport crop) for the *visible* error.

> Exact cells (any combination of None/Culled × Radix) must be **image-identical** to the reference
> (the goldens, and the radix JS oracle). Any diff is a bug. Approximate cells (Coarse, LOD) trade
> a bounded, *measured* error for speed; the readout makes the trade legible instead of guesswork.

---

## UI — a matrix of radio groups

A compact **"Splat Ordering" panel** in the splat settings, one labeled radio row per axis, so any
matrix cell is one click away and the current configuration is always visible. The panel below is the
original design. As of 2026-11-17 the **Sort row is removed**: Radix is the only sort and is not
user-selectable. The Reduction row and the Render row remain.

```
┌─ Splat Ordering ───────────────────────────┐
│ Reduction: (•) None  ( ) Culled  ( ) Coarse │
│            ( ) LOD                          │
│ Render:    (•) Instanced   ( ) Tiled        │
└─────────────────────────────────────────────┘
Stats overlay: … + "sort: X.X ms"
```

*Historical:* the original mock also had a `Sort: (•) Bitonic ( ) Radix` row (both live). That row was
removed with Bitonic.

> **Decision — matrix layout.** Orthogonal radio groups (not a flat list, not folded into the
> render toggle), rendered either inline in the Settings dropdown or in a small dedicated popover
> panel — the widget choice is a build-time detail; the *decision* is the three-axis matrix. Unbuilt
> cells (Coarse, LOD) are disabled/"soon" until their milestone lands, so the panel grows in place.

---

## Milestone sequencing

"All at once" has hard dependencies (radix needs the tile shader; LOD is research). So the
**matrix framework ships first** and cells fill in as backends land:

| Milestone | Delivers | Cells live | Risk |
|---|---|---|---|
| **A** ✅ | `ReductionStage`/`SortBackend` interfaces + `None` + `Bitonic` (refactor current) + matrix UI | None×Bitonic | low — pure refactor, must match today |
| **B** ✅ | `Culled` frustum cull + indirect draw + GPU-timestamp reduce/sort timing; octree built + measured → **grid wins** (see Resolved decision 4) | + Culled×Bitonic | done — grid cull ~0.066 ms, exact |
| **C** ✅ | `Radix` — 4×8-bit LSD, exact, ~13 dispatches, no pow2 padding | + ×Radix column | done — 6–8× faster sort, ~2–2.7× faster frame, pixel-identical |
| **D** | `Coarse` + vs-oracle quality readout | + Coarse×* | med — approximate; popping to tune |
| **E** | `LOD` — merged-Gaussian hierarchy | + LOD×* | high — own track, weeks |

> **2026-11-17:** Bitonic was removed. Rows A and B are historical, and the "Cells live" column
> describes the state at that milestone. The live cells are None×Radix and Culled×Radix.

Milestone A was independently testable: with only `None×Bitonic` wired, the render had to be
**byte-identical to the pre-refactor renderer**. The refactor was correct iff nothing changed on screen.

---

## Planned files

```
scripts/engine/ordering/
  reduction-stage.js       NEW  axis-1 base class / contract
  none-reduction.js        NEW  passthrough (indices[i]=i)
  culled-reduction.js      NEW  (B) grid/octree frustum cull → compact → indirect args
  coarse-reduction.js      NEW  (D) grid cell rank → key hints
  lod-reduction.js         NEW  (E) hierarchy cut
  sort-backend.js          NEW  axis-2 base class / contract
  bitonic-backend.js       (removed 2026-11-17) wrapped compute_keys + bitonic_step
  radix-backend.js         ✅   (C) 4×8-bit LSD radix backend
  spatial/grid.js          NEW  (B) build-at-load uniform/Morton grid over centers
  spatial/octree.js        NEW  (B) build-at-load loose octree over centers
assets/shaders/
  splat-radix-sort.wgsl    ✅   (C) encode + histogram/scan/scatter
  splat-cull.wgsl          NEW  (B) frustum test + compaction + indirect args
  splat-coarse.wgsl        NEW  (D) cell depth + key composition
```

Touched: [splat-renderer.js](../scripts/engine/renderers/splat-renderer.js) (compose reduction+sort
instead of the inline sort), [splat-tile-renderer.js](../scripts/engine/renderers/splat-tile-renderer.js)
(reduction feeds preprocess), [webgpu-scene.js](../scripts/engine/webgpu-scene.js)
(`setSplatReduction` + registries; `setSplatSort` was removed 2026-11-17), [webgpu-facade.js](../scripts/engine/webgpu-facade.js)
(expose them), [App.jsx](../ui/src/App.jsx) (the matrix panel + the `sort: X.X ms` overlay line).

---

## Resolved decisions

1. **Three-axis matrix** (Reduction × Sort × Render), not a flat strategy list — orthogonal axes
   that compose; the UI is a matrix of radio groups.
2. **Culled structure: prototype both** a uniform/Morton grid and a loose octree in milestone B;
   measure cull-throughput; keep the winner. The grid also backs `Coarse`.
3. **Culled count: indirect draw** — cull writes instance count to an indirect-args buffer consumed
   on-GPU; no per-frame readback stall.
4. **Culled structure winner: the uniform grid** (measured, milestone B). With the B4 GPU timer on
   the 85k plant, the grid cull runs in **~0.066 ms** — negligible against the **~0.92 ms** bitonic
   sort — and is visually exact (verified: None vs Culled pixel-identical at 17% and 59% culled, no
   edge artifacts). The octree's only edge is *tighter* culling, which can shave at most a fraction
   of an already-free 0.066 ms while the sort dominates 14×. So the **GPU octree cull is not built**:
   the octree is kept as a tested build-time module ([spatial/octree.js](../scripts/engine/ordering/spatial/octree.js))
   ready for a future scene large/clustered enough to matter, and the real optimization target moves
   to the **sort** (radix, milestone C). The reduction axis exposes only `None` and `Culled`.

### Still open (deferred to their milestone)

- **Matrix widget** — inline dropdown rows vs dedicated popover panel — a milestone-A UI detail.
- **Key-hint width `k`** for `Coarse` — how many high bits the cell rank claims — tuned in D against
  the popping readout.
```
