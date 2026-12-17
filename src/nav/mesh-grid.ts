// Walkable cells that keep the walker's body clear of the room mesh.
//
// spacegen's navigation grid marks cells walkable from its own occupancy map. The room mesh
// (mesh_web.glb) has more at body height than that map does: glass partitions, door leaves,
// panel edges. A route on the grid's cells can therefore brush the mesh (measured on New Home:
// 6 mm from the camera's axis between the sofa room and the hall). Here every walkable cell is
// measured against the mesh with the free-fly body (a vertical capsule from the floor to above the
// head, src/rooms/collision.ts), and a cell is kept only when the body there is at least `radiusM`
// from every triangle. Pure logic over the grid; the measurement comes in as a function.
//
// Frames: grid cells are in the floor frame (metres); `measure` takes a floor point and returns the
// body's distance to the mesh in metres (Infinity when nothing is within reach).

import type { Grid, Vec2 } from "./kit/navkit.js";

/** Distance (m) from the body standing at each walkable cell to the mesh; Infinity elsewhere or when far. */
export function meshClearance(grid: Grid, measure: (xy: Vec2) => number): Float32Array {
  const out = new Float32Array(grid.ny * grid.nx).fill(Infinity);
  for (let iy = 0; iy < grid.ny; iy++) {
    for (let ix = 0; ix < grid.nx; ix++) {
      const i = iy * grid.nx + ix;
      if (!grid.walk[i]) continue;
      out[i] = measure([grid.origin_xy[0] + (ix + 0.5) * grid.cell, grid.origin_xy[1] + (iy + 0.5) * grid.cell]);
    }
  }
  return out;
}

/**
 * The grid with only the cells whose body clearance to the mesh is at least `radiusM`. Its
 * `clear` (distance in cells to the nearest blocked cell, used by the planner's clearance cost)
 * is recomputed for the new set of cells.
 */
export function gridWithClearance(grid: Grid, clearance: Float32Array, radiusM: number): Grid {
  const n = grid.ny * grid.nx;
  const walk = new Uint8Array(n);
  for (let i = 0; i < n; i++) walk[i] = grid.walk[i] && clearance[i] >= radiusM ? 1 : 0;
  return gridWithCells(grid, walk, distanceInCells(walk, grid.nx, grid.ny, grid.clear));
}

/**
 * A copy of `grid` with other cells (`walk`) and clearance (`clear`). The route search caches its
 * clearance penalty on a grid (`penalty`, kit/navkit.js and grid-route.ts), worked out from that
 * grid's `clear`; a plain copy would keep the old grid's, and its routes would weigh the new
 * cells' nearness to walls by the old clearance. So the copy has none and works out its own.
 */
export function gridWithCells(grid: Grid, walk: Uint8Array, clear: Uint8Array): Grid {
  const out: Grid & { penalty?: Float32Array } = { ...grid, walk, clear };
  delete out.penalty;
  return out;
}

/**
 * Chamfer distance (in cells, 1 / √2 steps) from each walkable cell to the nearest blocked one,
 * rounded, at least 1 and capped by `cap` (0 in `cap` means no cap); 0 on blocked cells.
 */
export function distanceInCells(walk: Uint8Array, nx: number, ny: number, cap: Uint8Array): Uint8Array {
  const d = new Float32Array(nx * ny);
  for (let i = 0; i < d.length; i++) d[i] = walk[i] ? 255 : 0;
  const D = Math.SQRT2;
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const i = y * nx + x;
      if (!d[i]) continue;
      let v = d[i];
      if (x > 0) v = Math.min(v, d[i - 1] + 1);
      if (y > 0) v = Math.min(v, d[i - nx] + 1);
      if (x > 0 && y > 0) v = Math.min(v, d[i - nx - 1] + D);
      if (x + 1 < nx && y > 0) v = Math.min(v, d[i - nx + 1] + D);
      d[i] = v;
    }
  }
  for (let y = ny - 1; y >= 0; y--) {
    for (let x = nx - 1; x >= 0; x--) {
      const i = y * nx + x;
      if (!d[i]) continue;
      let v = d[i];
      if (x + 1 < nx) v = Math.min(v, d[i + 1] + 1);
      if (y + 1 < ny) v = Math.min(v, d[i + nx] + 1);
      if (x + 1 < nx && y + 1 < ny) v = Math.min(v, d[i + nx + 1] + D);
      if (x > 0 && y + 1 < ny) v = Math.min(v, d[i + nx - 1] + D);
      d[i] = v;
    }
  }
  const out = new Uint8Array(d.length);
  for (let i = 0; i < d.length; i++) out[i] = walk[i] ? Math.max(1, Math.min(Math.round(d[i]), cap[i] || 255)) : 0;
  return out;
}

/**
 * Cell distances run centre to centre; this much of a cell is taken off. Set against the exact
 * capsule-to-triangle measure on New Home's mesh (tests/route-clearance.probe.mjs): with 0.2 the
 * fast value is within -2.8 / +1.6 cm of the exact one for 90 % of the cells near the mesh.
 */
const CELL_BIAS = 0.2;

/**
 * Fast body clearance for every cell from the mesh triangles themselves: each triangle that
 * reaches into the body's height band (`bandM`, metres above the floor: the body spans from just
 * above the floor to above the head) marks the cells its top view covers or passes within half a
 * cell of; the clearance of a cell is then its distance to the nearest marked cell (a chamfer
 * distance transform), in metres, less CELL_BIAS of a cell. `triangles` are floor-frame metres
 * (x, y on the floor, z up), 9 numbers each. The band is measured from `floorAt` (floor-frame z
 * of the floor under a floor point; the local floor of a tiered scene, src/floor-height.ts) under
 * each triangle's centre, as the collider does (src/rooms/collision.ts), or from the floor plane
 * z = 0 without it. Only the cells in `measure` (default: the grid's walkable cells) are
 * measured; the others are Infinity.
 */
export function meshClearanceFromTriangles(
  grid: Grid,
  triangles: Float32Array,
  bandM: [number, number],
  floorAt: ((x: number, y: number) => number) | null = null,
  measure: Uint8Array = grid.walk,
): Float32Array {
  const { nx, ny, cell } = grid;
  const [ox, oy] = grid.origin_xy;
  const blocked = new Uint8Array(nx * ny);
  for (let t = 0; t + 8 < triangles.length; t += 9) {
    const low = Math.min(triangles[t + 2], triangles[t + 5], triangles[t + 8]);
    const high = Math.max(triangles[t + 2], triangles[t + 5], triangles[t + 8]);
    const floor = floorAt ? floorAt((triangles[t] + triangles[t + 3] + triangles[t + 6]) / 3, (triangles[t + 1] + triangles[t + 4] + triangles[t + 7]) / 3) : 0;
    if (high < floor + bandM[0] || low > floor + bandM[1]) continue;
    const ax = triangles[t], ay = triangles[t + 1], bx = triangles[t + 3], by = triangles[t + 4], cx = triangles[t + 6], cy = triangles[t + 7];
    // Only cells whose centre is within half a cell of the triangle's box can be within half a
    // cell of the triangle (a hair wider, against rounding).
    const x0 = Math.max(0, Math.ceil((Math.min(ax, bx, cx) - ox) / cell - 1 - 1e-6));
    const x1 = Math.min(nx - 1, Math.floor((Math.max(ax, bx, cx) - ox) / cell + 1e-6));
    const y0 = Math.max(0, Math.ceil((Math.min(ay, by, cy) - oy) / cell - 1 - 1e-6));
    const y1 = Math.min(ny - 1, Math.floor((Math.max(ay, by, cy) - oy) / cell + 1e-6));
    for (let iy = y0; iy <= y1; iy++) {
      for (let ix = x0; ix <= x1; ix++) {
        const i = iy * nx + ix;
        if (blocked[i]) continue;
        const px = ox + (ix + 0.5) * cell, py = oy + (iy + 0.5) * cell;
        if (distanceToTriangle2D(px, py, ax, ay, bx, by, cx, cy) <= cell * 0.5) blocked[i] = 1;
      }
    }
  }
  // Distance (cells) from each cell to the nearest blocked cell.
  const d = new Float32Array(nx * ny);
  for (let i = 0; i < d.length; i++) d[i] = blocked[i] ? 0 : 1e6;
  const D = Math.SQRT2;
  for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    const i = y * nx + x;
    let v = d[i];
    if (x > 0) v = Math.min(v, d[i - 1] + 1);
    if (y > 0) v = Math.min(v, d[i - nx] + 1);
    if (x > 0 && y > 0) v = Math.min(v, d[i - nx - 1] + D);
    if (x + 1 < nx && y > 0) v = Math.min(v, d[i - nx + 1] + D);
    d[i] = v;
  }
  for (let y = ny - 1; y >= 0; y--) for (let x = nx - 1; x >= 0; x--) {
    const i = y * nx + x;
    let v = d[i];
    if (x + 1 < nx) v = Math.min(v, d[i + 1] + 1);
    if (y + 1 < ny) v = Math.min(v, d[i + nx] + 1);
    if (x + 1 < nx && y + 1 < ny) v = Math.min(v, d[i + nx + 1] + D);
    if (x > 0 && y + 1 < ny) v = Math.min(v, d[i + nx - 1] + D);
    d[i] = v;
  }
  const out = new Float32Array(nx * ny).fill(Infinity);
  for (let i = 0; i < out.length; i++) if (measure[i]) out[i] = Math.max(0, d[i] * cell - CELL_BIAS * cell);
  return out;
}

/** Distance from point (px, py) to the 2D triangle a, b, c (0 inside). */
function distanceToTriangle2D(px: number, py: number, ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  const s1 = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
  const s2 = (cx - bx) * (py - by) - (cy - by) * (px - bx);
  const s3 = (ax - cx) * (py - cy) - (ay - cy) * (px - cx);
  if ((s1 >= 0 && s2 >= 0 && s3 >= 0) || (s1 <= 0 && s2 <= 0 && s3 <= 0)) {
    // Inside, or a degenerate (flat in top view) triangle: fall through to the edge distances then.
    const area = Math.abs((bx - ax) * (cy - ay) - (by - ay) * (cx - ax));
    if (area > 1e-12) return 0;
  }
  return Math.min(segment(px, py, ax, ay, bx, by), segment(px, py, bx, by, cx, cy), segment(px, py, cx, cy, ax, ay));
}

function segment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay;
  const length = dx * dx + dy * dy;
  const t = length > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length)) : 0;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}
