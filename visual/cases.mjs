/**
 * Visual-regression cases: camera pose × SH degree × reduction mode.
 *
 * rotX = pitch (radians), rotY = yaw (radians), zoom = camera distance.
 * sh = evaluated SH degree (0 flat … 3 full). reduction = 'none' | 'culled'.
 * render = 'instanced' (default) | 'tile'. sort = 'bitonic' (default) | 'radix'.
 * goldenOf = compare against another case's golden instead of owning one — how
 * the tile renderer is checked against the instanced renderer (its oracle).
 * Such cases never write goldens. threshold = per-case override of the
 * mismatch fraction.
 * effects = post-processing stack passed to engine.setPostEffects, e.g.
 * [{ id: 'blur', enabled: true, params: { radius: 6, sigma: 3 } }]; cases
 * without it run with the stack empty (the original, direct render path).
 * debug = splat debug view passed to engine.setSplatDebugMode ('normals' draws
 * the per-splat normal as colour; the tile renderer honours it too).
 * relight = state passed to engine.setSplatRelight, e.g. { enabled: true,
 * light: { type, direction | position, color, intensity }, ambient, amount };
 * cases without it run with relighting off (the original image).
 *
 * Edit freely — each case is one golden image. Names must be filesystem-safe.
 */
export const cases = [
    // --- baseline instanced (None reduction) across angles ---
    { name: 'front-sh3-none',    rotX: 0.0,  rotY: 0.0,          zoom: 5, sh: 3, reduction: 'none' },
    { name: 'side-sh3-none',     rotX: 0.0,  rotY: Math.PI / 2,  zoom: 5, sh: 3, reduction: 'none' },
    { name: 'threeq-sh3-none',   rotX: 0.4,  rotY: 0.8,          zoom: 5, sh: 3, reduction: 'none' },
    { name: 'top-sh3-none',      rotX: 1.1,  rotY: 0.0,          zoom: 5, sh: 3, reduction: 'none' },

    // --- SH-degree sweep (view-dependent colour) at a fixed angle ---
    { name: 'threeq-sh0-none',   rotX: 0.4,  rotY: 0.8,          zoom: 5, sh: 0, reduction: 'none' },
    { name: 'threeq-sh1-none',   rotX: 0.4,  rotY: 0.8,          zoom: 5, sh: 1, reduction: 'none' },
    { name: 'threeq-sh2-none',   rotX: 0.4,  rotY: 0.8,          zoom: 5, sh: 2, reduction: 'none' },

    // --- Culled reduction: should match None from angles that keep the scene on-screen ---
    { name: 'front-sh3-culled',  rotX: 0.0,  rotY: 0.0,          zoom: 5, sh: 3, reduction: 'culled' },
    { name: 'threeq-sh3-culled', rotX: 0.4,  rotY: 0.8,          zoom: 5, sh: 3, reduction: 'culled' },

    // --- Radix sort vs the bitonic oracle (radix must be a stable LSD sort) ---
    { name: 'radix-threeq-sh3', rotX: 0.4, rotY: 0.8,         zoom: 5, sh: 3, reduction: 'none', sort: 'radix', goldenOf: 'threeq-sh3-none' },
    { name: 'radix-side-sh3',   rotX: 0.0, rotY: Math.PI / 2, zoom: 5, sh: 3, reduction: 'none', sort: 'radix', goldenOf: 'side-sh3-none' },

    // --- Tile renderer vs the instanced oracle at the same pose ---
    // Tile accumulates in f32 and quantises once; instanced quantises every
    // 8-bit blend, so expect small colour drift rather than an exact match.
    { name: 'tile-front-sh3',  rotX: 0.0, rotY: 0.0,         zoom: 5, sh: 3, reduction: 'none', render: 'tile', goldenOf: 'front-sh3-none' },
    { name: 'tile-side-sh3',   rotX: 0.0, rotY: Math.PI / 2, zoom: 5, sh: 3, reduction: 'none', render: 'tile', goldenOf: 'side-sh3-none' },
    { name: 'tile-threeq-sh3', rotX: 0.4, rotY: 0.8,         zoom: 5, sh: 3, reduction: 'none', render: 'tile', goldenOf: 'threeq-sh3-none' },
    { name: 'tile-top-sh3',    rotX: 1.1, rotY: 0.0,         zoom: 5, sh: 3, reduction: 'none', render: 'tile', goldenOf: 'top-sh3-none' },
    { name: 'tile-threeq-sh0', rotX: 0.4, rotY: 0.8,         zoom: 5, sh: 0, reduction: 'none', render: 'tile', goldenOf: 'threeq-sh0-none' },

    // --- Post-processing (splats: blur only, no depth) ---
    // Blur with radius/sigma 0 is an exact copy, so this is the offscreen
    // colour path itself checked against the direct-render oracle.
    { name: 'fx-identity-front', rotX: 0.0, rotY: 0.0, zoom: 5, sh: 3, reduction: 'none', goldenOf: 'front-sh3-none',
      effects: [{ id: 'blur', enabled: true, params: { radius: 0, sigma: 0 } }] },
    { name: 'fx-blur-front', rotX: 0.0, rotY: 0.0, zoom: 5, sh: 3, reduction: 'none',
      effects: [{ id: 'blur', enabled: true, params: { radius: 6, sigma: 3 } }] },
    // Same blur over the tile renderer's output; same tolerance as the other tile cases.
    { name: 'fx-blur-tile-front', rotX: 0.0, rotY: 0.0, zoom: 5, sh: 3, reduction: 'none', render: 'tile', goldenOf: 'fx-blur-front',
      effects: [{ id: 'blur', enabled: true, params: { radius: 6, sigma: 3 } }] },

    // --- Relight + normals (approximate splat relighting) ---
    // The tile renderer shares relightSplat() with the instanced one, so each
    // tile case is checked against its instanced twin.
    { name: 'relight-threeq-dir', rotX: 0.4, rotY: 0.8, zoom: 5, sh: 3, reduction: 'none',
      relight: { enabled: true, light: { type: 'directional', direction: [-0.5, -1, -0.3], color: [1, 0.85, 0.7], intensity: 1.5 }, ambient: 0.25, amount: 1 } },
    { name: 'tile-relight-threeq-dir', rotX: 0.4, rotY: 0.8, zoom: 5, sh: 3, reduction: 'none', render: 'tile', goldenOf: 'relight-threeq-dir',
      relight: { enabled: true, light: { type: 'directional', direction: [-0.5, -1, -0.3], color: [1, 0.85, 0.7], intensity: 1.5 }, ambient: 0.25, amount: 1 } },
    { name: 'normals-threeq', rotX: 0.4, rotY: 0.8, zoom: 5, sh: 3, reduction: 'none', debug: 'normals' },
    { name: 'tile-normals-threeq', rotX: 0.4, rotY: 0.8, zoom: 5, sh: 3, reduction: 'none', render: 'tile', debug: 'normals', goldenOf: 'normals-threeq' },
];
