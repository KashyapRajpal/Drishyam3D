import {
  extractFrustumPlanes, viewProjection, aabbInFrustum, cellVisibility, flattenPlanes, countVisibleSplats,
} from '../scripts/engine/ordering/spatial/frustum.js';
import { buildGrid, cellAABB } from '../scripts/engine/ordering/spatial/grid.js';
import { createPerspectiveMatrix, createLookAtMatrix } from '../scripts/engine/matrix.js';

/** Deterministic LCG — same style as grid.test.js. */
function makeRand(seed) {
  let s = seed;
  return () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
}

// Camera at (0,0,5) looking at the origin down -z; 45° fov, aspect 1, near 0.1, far 100.
function cameraVP() {
  const proj = createPerspectiveMatrix((45 * Math.PI) / 180, 1, 0.1, 100);
  const view = createLookAtMatrix([0, 0, 5], [0, 0, 0], [0, 1, 0]);
  return viewProjection(proj, view);
}

function box(cx, cy, cz, h = 0.5) {
  return { min: [cx - h, cy - h, cz - h], max: [cx + h, cy + h, cz + h] };
}

describe('extractFrustumPlanes', () => {
  test('returns six normalized planes', () => {
    const planes = extractFrustumPlanes(cameraVP());
    expect(planes).toHaveLength(6);
    for (const [a, b, c] of planes) {
      expect(Math.hypot(a, b, c)).toBeCloseTo(1, 5);
    }
  });
});

describe('aabbInFrustum — visibility against a known camera', () => {
  const planes = extractFrustumPlanes(cameraVP());

  test('box at the origin is visible', () => {
    const b = box(0, 0, 0);
    expect(aabbInFrustum(planes, b.min, b.max)).toBe(true);
  });

  test('box behind the camera is culled', () => {
    const b = box(0, 0, 8); // z > eye.z (5) → behind
    expect(aabbInFrustum(planes, b.min, b.max)).toBe(false);
  });

  test('box far off to the right is culled', () => {
    const b = box(100, 0, 0);
    expect(aabbInFrustum(planes, b.min, b.max)).toBe(false);
  });

  test('box far above is culled', () => {
    const b = box(0, 100, 0);
    expect(aabbInFrustum(planes, b.min, b.max)).toBe(false);
  });

  test('box beyond the far plane is culled', () => {
    const b = box(0, 0, -200); // past far=100 from eye at z=5
    expect(aabbInFrustum(planes, b.min, b.max)).toBe(false);
  });

  test('box just in front of the camera is visible', () => {
    const b = box(0, 0, 3); // between near and origin
    expect(aabbInFrustum(planes, b.min, b.max)).toBe(true);
  });

  test('a huge box enclosing the frustum is kept (conservative)', () => {
    expect(aabbInFrustum(planes, [-1000, -1000, -1000], [1000, 1000, 1000])).toBe(true);
  });
});

describe('cellVisibility — CPU twin of the cull_cells pass', () => {
  // Splats spread far along ±x so distant cells fall outside the camera's fov.
  function scene() {
    const count = 400;
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      positions[i * 3] = (i / (count - 1)) * 100 - 50; // x from -50..50
      positions[i * 3 + 1] = 0;
      positions[i * 3 + 2] = 0;
    }
    return { positions, count };
  }
  function cellIndexOf(grid, x, y, z) {
    const q = (p, mn, cs, dim) => Math.min(dim - 1, Math.max(0, Math.floor((p - mn) / cs)));
    const cx = q(x, grid.min[0], grid.cellSize[0], grid.dim);
    const cy = q(y, grid.min[1], grid.cellSize[1], grid.dim);
    const cz = q(z, grid.min[2], grid.cellSize[2], grid.dim);
    return (cz * grid.dim + cy) * grid.dim + cx;
  }

  test('culls distant cells but keeps the ones the camera looks at', () => {
    const { positions, count } = scene();
    const grid = buildGrid(positions, count, { dim: 8 });
    const planes = extractFrustumPlanes(cameraVP());
    const vis = cellVisibility(grid, planes);

    let visibleCells = 0;
    for (const v of vis) visibleCells += v;
    // Non-trivial: some cells visible, some culled.
    expect(visibleCells).toBeGreaterThan(0);
    expect(visibleCells).toBeLessThan(grid.cellCount);

    // The origin (dead center of view) is visible; the far +x end is culled.
    expect(vis[cellIndexOf(grid, 0, 0, 0)]).toBe(1);
    expect(vis[cellIndexOf(grid, 50, 0, 0)]).toBe(0);
  });
});

describe('countVisibleSplats — equals the per-cell reference exactly', () => {
  // The pre-optimisation count: cellAABB + aabbInFrustum per cell, summing populations.
  function referenceCount(grid, planes) {
    let visible = 0;
    for (let c = 0; c < grid.cellCount; c++) {
      const box = cellAABB(grid, c);
      if (aabbInFrustum(planes, box.min, box.max)) visible += grid.cellStart[c + 1] - grid.cellStart[c];
    }
    return visible;
  }

  function randomCloud(rand, count, half) {
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count * 3; i++) positions[i] = (rand() * 2 - 1) * half;
    return positions;
  }

  test('random planes (unnormalised, arbitrary offsets)', () => {
    const rand = makeRand(3);
    const count = 800;
    const grid = buildGrid(randomCloud(rand, count, 4), count, { dim: 16 });
    for (let k = 0; k < 200; k++) {
      const planes = Array.from({ length: 6 }, () => [
        rand() * 2 - 1, rand() * 2 - 1, rand() * 2 - 1, (rand() * 2 - 1) * 3,
      ]);
      expect(countVisibleSplats(grid, flattenPlanes(planes))).toBe(referenceCount(grid, planes));
    }
  });

  test('camera frusta from random poses; visible counts vary across poses', () => {
    const rand = makeRand(9);
    const count = 800;
    const grid = buildGrid(randomCloud(rand, count, 8), count, { dim: 16 });
    const proj = createPerspectiveMatrix((45 * Math.PI) / 180, 1.6, 0.1, 60);
    const seen = new Set();
    for (let k = 0; k < 100; k++) {
      const eye = [rand() * 20 - 10, rand() * 20 - 10, rand() * 20 - 10];
      const target = [rand() * 6 - 3, rand() * 6 - 3, rand() * 6 - 3];
      const view = createLookAtMatrix(eye, target, [0, 1, 0]);
      const planes = extractFrustumPlanes(viewProjection(proj, view));
      const exact = countVisibleSplats(grid, flattenPlanes(planes));
      expect(exact).toBe(referenceCount(grid, planes));
      // The same planes give the same answer through the per-cell visibility array.
      const vis = cellVisibility(grid, planes);
      let fromVis = 0;
      for (let c = 0; c < grid.cellCount; c++) if (vis[c]) fromVis += grid.cellStart[c + 1] - grid.cellStart[c];
      expect(fromVis).toBe(exact);
      seen.add(exact);
    }
    // Non-trivial: poses see different amounts of the cloud, not all or nothing.
    expect(seen.size).toBeGreaterThan(1);
  });
});
