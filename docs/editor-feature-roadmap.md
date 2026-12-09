# Drishyam3D Feature Roadmap

Comprehensive architecture and delivery roadmap for **Drishyam3D** — tracking completed milestones, active work, and forward-looking capabilities across engine rendering, UI workspaces, and developer tooling.

---

## Milestone Status Overview

| Phase | Milestone / Capability | Status | Highlights |
| :--- | :--- | :---: | :--- |
| **Phase 0** | **Stats & Diagnostics Overlay** | ✅ Completed | Real-time EMA FPS, frame times, triangle/splat counts, backend indicators. |
| **Phase 1** | **Local File System Access API** | ✅ Completed | Native `Cmd+O` / `Cmd+S` disk save/load for WGSL/GLSL shaders and JS scene scripts. |
| **Phase 2** | **Texture & Logo Mapping** | ✅ Completed | Drishyam3D logo mapping across 3D primitives; single-texture upload support. |
| **Phase 3** | **Ray Tracing & Hybrid Shadows** | ✅ Completed | CPU/GPU Progressive Path Tracing (Cornell Box) + Real-time Hybrid Ray-Traced Shadows. |
| **Phase 3a**| **3D Gaussian Splatting (3DGS)** | ✅ Completed | Neural `.ply` ingestion, GPU radix depth sort, frustum culling, SH degree 0–3, alpha blending. |
| **Phase 3e**| **Compute Tile Renderer (3DGS)** | ✅ Completed | 16×16 tile binning on the GPU: prefix-scan duplication, exact conic-vs-tile culling, radix-sorted (tile, depth) keys, shared-memory front-to-back composite, Tile Density debug view. |
| **Phase 3b**| **Split-Screen Compare Slider** | ❌ Removed | Scaffolding removed during UI modernization; may return with the post-processing before/after view. |
| **Phase 3c**| **UI Modernization & Dual Modes** | ✅ Completed | Minimal View Mode (floating glass HUD) + Studio Edit Mode (tabbed CodeMirror IDE). |
| **Phase 3d**| **Automated Doc & Screenshot System**| ✅ Completed | Headless WebGPU Playwright screenshot runner & automated README sync (`npm run docs:screenshots`). |
| **Phase 6a**| **Textured & Colored PLY Mesh Loader**| ✅ Completed | Header inspection for 3DGS vs mesh, Artec UV indexing, uint32 index buffer support. |
| **Phase 4** | **Post-Processing Effects SDK** | ✅ Completed | Offscreen colour/depth targets, pragma-authored effect passes, Gaussian Blur & Depth of Field (mesh only), reorderable effects panel. See [post-processing.md](post-processing.md). |
| **Phase 5** | **Multi-Texture PBR Materials** | 📅 Planned | Albedo, Normal, Roughness, Metallic texture slots with PBR WGSL/GLSL shaders. |
| **Phase 6b**| **Niantic .spz Splats** | ✅ Completed | `.spz` v1–v3 (gzip container) decoded in the splat worker via `DecompressionStream('gzip')` and converted from SPZ's RUB frame to the `.ply` RDF frame; WebGPU only. The zstd v4 container is not supported yet. (Binary glTF `.glb` import already ships.) |
| **Phase 7** | **Camera Orbit Animation & 4K Recording**| 📅 Planned | Spline-based camera paths and high-res WebM canvas export. |

---

## Completed Highlights

### 1. Dual Workspace Architecture (Minimal View + Studio Edit)
- **Minimal View Mode**: Uncluttered full-viewport viewing with floating dark-glass control bar, backend selector, render mode pill, and collapsible Quick Guide HUD.
- **Studio Edit Mode**: Full 3-panel IDE with categorized top menu (**File**, **Examples**, **Shapes**, **Render Engine**, **View**, **Help**), file explorer, and tabbed CodeMirror editor.
- **Persistent Viewport**: Canvas is never destroyed when switching modes, preserving WebGPU contexts and animation loops.

### 2. Hardware Ray Tracing & Progressive Path Tracing
- **Progressive Global Illumination**: Multi-bounce diffuse path tracing with real-time SPP accumulation, live pause/resume controls, and a Max samples cap (1–100,000, logarithmic; default 100,000). Accumulation stops at the cap. Lowering it below the current count stops immediately, and raising it resumes without a reset. Progress shows as `spp / cap`. CPU and GPU path tracing only.
- **Hybrid Real-Time Shadows**: WebGPU G-buffer rasterization coupled with compute-traced hard shadow rays for retained glTF models.
- **Acceleration Structures**: Built-in BLAS and TLAS builders with SAH/BVH acceleration.

### 3. Neural 3D Gaussian Splatting
- **GPU Radix Ordering**: Per-frame depth sorting on WebGPU compute shaders (4-pass 8-bit LSD radix, exact), with optional frustum culling (Reduction axis: None / Culled) and GPU timing. The earlier bitonic sort was removed on 2026-11-17. See [splat-ordering.md](splat-ordering.md).
- **Spherical Harmonics**: View-dependent color representation (degrees 0–3) with premultiplied alpha blending.
- **Compute Tile Renderer**: A second splat renderer that bins splats into 16×16 screen tiles on the GPU and composites each tile from shared memory, with a Tile Density heatmap for inspecting per-tile overlap. See [splat-rendering.md](splat-rendering.md#compute-tile-renderer).

### 4. Post-Processing Effects SDK
- **Offscreen Pipeline**: On the WebGPU raster path the scene renders to an offscreen colour target (and the mesh depth buffer), then an effect chain writes the swapchain. With no effect enabled the original direct path runs unchanged.
- **Authorable Passes**: Effect shaders declare their parameters with `//! param name type default min max` pragmas that drive both the uniform layout and the UI sliders.
- **Effects**: Separable Gaussian Blur (meshes and splats) and Depth of Field (meshes only; splats write no depth), with a reorderable effects panel. See [post-processing.md](post-processing.md).

### 5. Automated Screenshot & Docs Synchronizer
- **Declarative Scenarios**: `visual/readme-scenarios.mjs` defines test recipes across all features.
- **Automated Capture**: `npm run docs:screenshots` drives Chrome with WebGPU flags to generate 2x retina images and sync `README.md`.

---

## Upcoming Phases


### Phase 5 — Multi-Texture PBR Materials
- **Expanded Texture Slots**: 4 distinct material channels (Albedo, Normal, Roughness, ORM).
- **PBR Pipeline**: Physically-based rendering in WGSL and GLSL with environment map support.

### Phase 6b — Compressed Neural Splats
- **Niantic `.spz`** ✅: Compressed Gaussian splat decompression via `DecompressionStream('gzip')` (`scripts/engine/spz-loader.js`). Versions 1–3 are supported; version 4 (zstd multi-stream) is rejected with a clear error.

### Phase 7 — Cinematic Camera & Recording
- **Keyframe Orbit Paths**: Smooth Bézier/spline camera fly-through sequences.
- **Direct Canvas Video Export**: Real-time 60fps / 4K WebM recording via `MediaRecorder` API.
