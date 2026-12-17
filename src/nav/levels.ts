// Floor levels for route planning on scenes whose floor is not one plane (a stage, tiered
// seating, split levels): where the mesh shows the true floor, which neighbouring cells a person
// cannot walk between (a ledge: a stage edge, a tier wall), and where a route goes up or down.
//
// Why: the bundle's local floor (`grid.floor`, src/floor-height.ts) is smoothed, so a 0.8 m
// stage edge reads as a gentle slope there, and spacegen's walkable grid on a tiered scene is cut
// into pieces at every level change (on Auditorium the stage, the floor in front of it and the
// upper level are separate pieces: the cells at the top of the stage stairs are not walkable).
// Here the true floor comes from the scene mesh instead:
//
//   1. True floor per cell (`trueFloorOfCells`): the highest up-facing mesh triangle over the cell
//      centre within a window around the smoothed floor (FLOOR_SEARCH_M). NaN where the mesh has
//      none (a hole, or nothing near the floor).
//   2. Bridges (`bridgeCandidates`, `levelMap`): cells spacegen left out next to its walkable cells
//      (within BRIDGE_M) that the mesh shows as floor and that keep the body's clearance from the
//      mesh. They join the pieces where the stairs are, e.g. the top of the stage stairs.
//   3. Ledges (`levelMap`): between 4-neighbouring cells of the walkable set (grid cells and
//      bridges) whose true floors differ by more than LEDGE_STEP_M, the higher cell is blocked.
//      Every crossing of a ledge then has a blocked cell on it, and the planner's diagonal moves
//      need both side cells free, so no route steps off a stage edge or a tier wall; stairs and
//      ramps, whose steps between 0.1 m cells are lower, stay open.
//   4. Level changes along a route (`levelChanges`): where the floor under it rises or falls by
//      at least LEVEL_CHANGE_MIN_M, for the "Walk to" card's steps.
//
// Frames and units: the floor frame of the nav bundle, metres (x, y on the floor, z up), and the
// grid of spacegen's navmap (row-major [iy * nx + ix], row 0 = smallest y, cell centres at
// origin + (i + 0.5) * cell). Pure logic, no three.js and no DOM, so Node tests run it.

import type { Grid, RouteStep, Vec2 } from "./kit/navkit.js";
import { distanceInCells, gridWithCells } from "./mesh-grid.ts";

/**
 * Largest floor height difference (m) between neighbouring 0.1 m cells that a person walks
 * across; anything higher is a ledge. Set from Auditorium's mesh: the stage stairs' top riser
 * measures 0.32 to 0.38 m between cells there (the mesh rounds the step's nosing off), the other
 * risers 0.05 to 0.2 m, the stage edge 0.8 m; neighbouring cells on one floor differ by under
 * 0.19 m for 99.9 % of the pairs. A little above the collider's step (LOCAL_FLOOR_STEP_M, 0.35 m,
 * src/floor-height.ts) so the stairs' top step is not cut in half by mesh noise.
 */
export const LEDGE_STEP_M = 0.4;
/** A triangle is floor when its normal is within about 45 degrees of vertical (|n.z| >= this). */
const UP_NORMAL_Z = 0.7;
/** The true floor is looked for from this far below to this far above the smoothed floor, metres. */
export const FLOOR_SEARCH_M = { below: 1.0, above: 0.5 } as const;
/** Cells spacegen left out at most this far (m) from its walkable cells may join as bridges. */
export const BRIDGE_M = 0.6;
/** A route goes up or down a level where the floor changes by at least this much (m). */
export const LEVEL_CHANGE_MIN_M = 0.3;
/** The floor along a route is read every this many metres. */
const SAMPLE_M = 0.1;
/** Grade (rise over run) measured over GRADE_WINDOW_M that counts as going up or down. */
const MIN_GRADE = 0.1;
const GRADE_WINDOW_M = 1.0;
/** Two climbs in the same direction this close (m, a landing) are one level change. */
const MERGE_GAP_M = 1.0;
/** A true-floor step at least this high (m) between samples is a riser: the change is stairs. */
const RISER_M = 0.06;

/** Floor heights per grid cell (floor-frame z, metres) and what the planner may walk on. */
export interface LevelMap {
  /**
   * True floor per cell (m) on the walkable set (grid cells and bridges): the mesh floor, a 3x3
   * median against mesh noise, cells without a mesh floor filled from the nearest that has one.
   * NaN off the walkable set.
   */
  floor: Float32Array;
  /** 1 for cells spacegen left out that join the walkable set (mesh floor, body clearance kept). */
  bridge: Uint8Array;
  /** 1 for the higher cell of each pair of neighbours across a ledge (blocked for routes). */
  ledge: Uint8Array;
  bridgeCount: number;
  ledgeCount: number;
}

/**
 * True floor height (floor-frame z, m) of every grid cell from the mesh: the highest up-facing
 * triangle over the cell centre between FLOOR_SEARCH_M below and above `smoothed` (the
 * smoothed local floor per cell); NaN where there is none. `triangles` are 9 numbers each, in
 * floor-frame metres, or in another frame that `toFloor` (row-major 3x4 affine map to the floor
 * frame) maps there; they are read in place, not copied (a large scene's mesh is hundreds of MB).
 * Each triangle visits only the cells in its own box.
 */
export function trueFloorOfCells(grid: Grid, smoothed: Float32Array, triangles: Float32Array, toFloor: number[] | null = null): Float32Array {
  const { nx, ny, cell } = grid;
  const [ox, oy] = grid.origin_xy;
  const m = toFloor ?? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
  const out = new Float32Array(nx * ny).fill(NaN);
  const p = new Float64Array(9);
  for (let t = 0; t + 8 < triangles.length; t += 9) {
    for (let k = 0; k < 9; k += 3) {
      const x = triangles[t + k], y = triangles[t + k + 1], z = triangles[t + k + 2];
      p[k] = m[0] * x + m[1] * y + m[2] * z + m[3];
      p[k + 1] = m[4] * x + m[5] * y + m[6] * z + m[7];
      p[k + 2] = m[8] * x + m[9] * y + m[10] * z + m[11];
    }
    const ax = p[0], ay = p[1], az = p[2];
    const ux = p[3] - ax, uy = p[4] - ay, uz = p[5] - az;
    const wx = p[6] - ax, wy = p[7] - ay, wz = p[8] - az;
    const det = ux * wy - wx * uy; // the normal's z (twice the area in top view)
    const length = Math.hypot(uy * wz - uz * wy, uz * wx - ux * wz, det);
    if (!(length > 0) || Math.abs(det) < UP_NORMAL_Z * length || Math.abs(det) < 1e-12) continue;
    const x0 = Math.max(0, Math.ceil((Math.min(ax, ax + ux, ax + wx) - ox) / cell - 0.5));
    const x1 = Math.min(nx - 1, Math.floor((Math.max(ax, ax + ux, ax + wx) - ox) / cell - 0.5));
    const y0 = Math.max(0, Math.ceil((Math.min(ay, ay + uy, ay + wy) - oy) / cell - 0.5));
    const y1 = Math.min(ny - 1, Math.floor((Math.max(ay, ay + uy, ay + wy) - oy) / cell - 0.5));
    for (let iy = y0; iy <= y1; iy++) {
      const py = oy + (iy + 0.5) * cell - ay;
      for (let ix = x0; ix <= x1; ix++) {
        const px = ox + (ix + 0.5) * cell - ax;
        const u = (px * wy - wx * py) / det;
        const v = (ux * py - px * uy) / det;
        if (u < 0 || v < 0 || u + v > 1) continue;
        const i = iy * nx + ix;
        const z = az + u * uz + v * wz;
        if (z < smoothed[i] - FLOOR_SEARCH_M.below || z > smoothed[i] + FLOOR_SEARCH_M.above) continue;
        if (!(out[i] >= z)) out[i] = z;
      }
    }
  }
  return out;
}

/**
 * The floor a body stands on, per cell (m): the true floor (`trueFloorOfCells`) on spacegen's
 * walkable cells, a 3x3 median of it over those cells (against mesh noise), and every other cell
 * (seat rows, walls, holes) the floor of the nearest walkable cell that has one, breadth first.
 * `fallback` (the smoothed floor) where no cell has a floor at all. The collider measures the
 * body's lower end from it on scenes with local floors, so a tread between two seat rows is the
 * floor there, not the 1.5 m-smoothed slope across the tiers that sits up to half a metre above
 * or below it (src/rooms/collision.ts `bodyFloorAt`).
 */
export function walkingFloor(grid: Grid, trueFloor: Float32Array, fallback: Float32Array): Float32Array {
  const { nx, ny } = grid;
  const n = nx * ny;
  const on = (i: number) => grid.walk[i] === 1 && !Number.isNaN(trueFloor[i]);
  const out = new Float32Array(n).fill(NaN);
  const window: number[] = [];
  for (let iy = 0; iy < ny; iy++) {
    for (let ix = 0; ix < nx; ix++) {
      const i = iy * nx + ix;
      if (!on(i)) continue;
      window.length = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const y = iy + dy, x = ix + dx;
          if (y >= 0 && y < ny && x >= 0 && x < nx && on(y * nx + x)) window.push(trueFloor[y * nx + x]);
        }
      }
      window.sort((a, b) => a - b);
      out[i] = window.length % 2 ? window[(window.length - 1) / 2] : (window[window.length / 2 - 1] + window[window.length / 2]) / 2;
    }
  }
  const queue = new Int32Array(n);
  let head = 0, tail = 0;
  for (let i = 0; i < n; i++) if (!Number.isNaN(out[i])) queue[tail++] = i;
  while (head < tail) {
    const i = queue[head++];
    const iy = Math.floor(i / nx), ix = i - iy * nx;
    for (const j of [ix > 0 ? i - 1 : -1, ix + 1 < nx ? i + 1 : -1, iy > 0 ? i - nx : -1, iy + 1 < ny ? i + nx : -1]) {
      if (j < 0 || !Number.isNaN(out[j])) continue;
      out[j] = out[i];
      queue[tail++] = j;
    }
  }
  for (let i = 0; i < n; i++) if (Number.isNaN(out[i])) out[i] = fallback[i];
  return out;
}

/** Cells spacegen left out that may become bridges: a mesh floor, within BRIDGE_M of a walkable cell. */
export function bridgeCandidates(grid: Grid, trueFloor: Float32Array): Uint8Array {
  const n = grid.nx * grid.ny;
  const off = new Uint8Array(n);
  for (let i = 0; i < n; i++) off[i] = grid.walk[i] ? 0 : 1;
  // Distance (cells) from each left-out cell to the nearest walkable one.
  const distance = distanceInCells(off, grid.nx, grid.ny, new Uint8Array(n).fill(255));
  const reach = BRIDGE_M / grid.cell;
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = off[i] && distance[i] <= reach && !Number.isNaN(trueFloor[i]) ? 1 : 0;
  return out;
}

/**
 * The level map of a grid: bridges (candidates whose body clearance to the mesh, `clearance`
 * in metres per cell, is at least `radiusM`; none without a clearance), the true floor on the
 * walkable set, and the ledge cells.
 */
export function levelMap(grid: Grid, trueFloor: Float32Array, clearance: Float32Array | null, radiusM: number): LevelMap {
  const { nx, ny } = grid;
  const n = nx * ny;
  const candidates = bridgeCandidates(grid, trueFloor);
  const bridge = new Uint8Array(n);
  let bridgeCount = 0;
  if (clearance) {
    for (let i = 0; i < n; i++) {
      if (candidates[i] && clearance[i] >= radiusM) {
        bridge[i] = 1;
        bridgeCount++;
      }
    }
  }
  const on = (i: number) => grid.walk[i] === 1 || bridge[i] === 1;

  // A 3x3 median of the mesh floor over the walkable set: a lone spike (a seat edge, a hole's
  // rim) goes, step edges stay where they are.
  const floor = new Float32Array(n).fill(NaN);
  const window: number[] = [];
  for (let iy = 0; iy < ny; iy++) {
    for (let ix = 0; ix < nx; ix++) {
      const i = iy * nx + ix;
      if (!on(i) || Number.isNaN(trueFloor[i])) continue;
      window.length = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const y = iy + dy, x = ix + dx;
          if (y < 0 || y >= ny || x < 0 || x >= nx) continue;
          const j = y * nx + x;
          if (on(j) && !Number.isNaN(trueFloor[j])) window.push(trueFloor[j]);
        }
      }
      window.sort((a, b) => a - b);
      floor[i] = window.length % 2 ? window[(window.length - 1) / 2] : (window[window.length / 2 - 1] + window[window.length / 2]) / 2;
    }
  }

  // Walkable cells without a mesh floor take the floor of the nearest cell that has one
  // (breadth first over the walkable set), so a ledge behind a hole in the mesh still shows.
  const queue = new Int32Array(n);
  let head = 0, tail = 0;
  for (let i = 0; i < n; i++) if (!Number.isNaN(floor[i])) queue[tail++] = i;
  while (head < tail) {
    const i = queue[head++];
    const iy = Math.floor(i / nx), ix = i - iy * nx;
    for (const j of [ix > 0 ? i - 1 : -1, ix + 1 < nx ? i + 1 : -1, iy > 0 ? i - nx : -1, iy + 1 < ny ? i + nx : -1]) {
      if (j < 0 || !on(j) || !Number.isNaN(floor[j])) continue;
      floor[j] = floor[i];
      queue[tail++] = j;
    }
  }

  // Ledges: the higher cell of every 4-neighbour pair on the walkable set that differs by more
  // than a step. 4-neighbours are enough: the planner moves diagonally only when both cells
  // beside the move are walkable, and one of those is then across the same ledge.
  const ledge = new Uint8Array(n);
  let ledgeCount = 0;
  const mark = (i: number, j: number) => {
    if (!(Math.abs(floor[i] - floor[j]) > LEDGE_STEP_M)) return; // false for NaN too
    const high = floor[i] > floor[j] ? i : j;
    if (!ledge[high]) ledgeCount++;
    ledge[high] = 1;
  };
  for (let iy = 0; iy < ny; iy++) {
    for (let ix = 0; ix < nx; ix++) {
      const i = iy * nx + ix;
      if (Number.isNaN(floor[i])) continue;
      if (ix + 1 < nx) mark(i, i + 1);
      if (iy + 1 < ny) mark(i, i + nx);
    }
  }
  return { floor, bridge, ledge, bridgeCount, ledgeCount };
}

/**
 * The grid routes may use on a scene with levels: spacegen's walkable cells and the bridges,
 * without the ledge cells, and (with `clearance`, metres per cell) only cells at least `radiusM`
 * from the mesh. `clear` (the planner's distance to the nearest blocked cell, in cells) is
 * recomputed for the new set, so routes keep away from ledges as from walls.
 */
export function levelGrid(grid: Grid, map: LevelMap, clearance: Float32Array | null = null, radiusM = 0): Grid {
  const n = grid.nx * grid.ny;
  const walk = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    walk[i] = (grid.walk[i] || map.bridge[i]) && !map.ledge[i] && (!clearance || clearance[i] >= radiusM) ? 1 : 0;
  }
  // A bridge has no spacegen clearance to cap the new one with: the cap is open (255) there.
  const cap = Uint8Array.from(grid.clear, (value, i) => (map.bridge[i] ? 255 : value));
  return gridWithCells(grid, walk, distanceInCells(walk, grid.nx, grid.ny, cap));
}

/** Floor points every `step` metres along a polyline, with the distance along it (m). */
function samples(polyline: Vec2[], step: number): { xy: Vec2; s: number }[] {
  const out: { xy: Vec2; s: number }[] = [];
  if (polyline.length === 0) return out;
  out.push({ xy: polyline[0], s: 0 });
  let s = 0;
  let next = step;
  for (let k = 1; k < polyline.length; k++) {
    const [ax, ay] = polyline[k - 1];
    const [bx, by] = polyline[k];
    const length = Math.hypot(bx - ax, by - ay);
    while (next < s + length) {
      const t = (next - s) / length;
      out.push({ xy: [ax + (bx - ax) * t, ay + (by - ay) * t], s: next });
      next += step;
    }
    s += length;
  }
  const last = polyline[polyline.length - 1];
  if (s - out[out.length - 1].s > 1e-9) out.push({ xy: last, s });
  return out;
}

/** True floor (m) of the cell under a floor point, NaN off the grid or the walkable set. */
export function floorOfCell(grid: Grid, floor: Float32Array, xy: Vec2): number {
  const ix = Math.floor((xy[0] - grid.origin_xy[0]) / grid.cell);
  const iy = Math.floor((xy[1] - grid.origin_xy[1]) / grid.cell);
  if (ix < 0 || iy < 0 || ix >= grid.nx || iy >= grid.ny) return NaN;
  return floor[iy * grid.nx + ix];
}

/**
 * True when a route steps across a ledge: along the polyline the true floor jumps by more than
 * LEDGE_STEP_M within half a metre (cells without a floor are passed over). Only plans made on
 * the fallback tiers can do that (src/nav/clear-planner.ts).
 */
export function crossesLedge(grid: Grid, trueFloor: Float32Array, polyline: Vec2[]): boolean {
  let last = NaN;
  let lastS = -Infinity;
  for (const { xy, s } of samples(polyline, grid.cell / 2)) {
    const z = floorOfCell(grid, trueFloor, xy);
    if (Number.isNaN(z)) continue;
    if (!Number.isNaN(last) && s - lastS <= 0.5 && Math.abs(z - last) > LEDGE_STEP_M) return true;
    last = z;
    lastS = s;
  }
  return false;
}

/**
 * The largest jump of the true floor (m) along a polyline between samples at most half a metre
 * apart (as `crossesLedge` reads it): the height of the drop a route across a ledge takes.
 */
export function largestStep(grid: Grid, trueFloor: Float32Array, polyline: Vec2[]): number {
  let last = NaN;
  let lastS = -Infinity;
  let worst = 0;
  for (const { xy, s } of samples(polyline, grid.cell / 2)) {
    const z = floorOfCell(grid, trueFloor, xy);
    if (Number.isNaN(z)) continue;
    if (!Number.isNaN(last) && s - lastS <= 0.5) worst = Math.max(worst, Math.abs(z - last));
    last = z;
    lastS = s;
  }
  return worst;
}

/**
 * One place where a route goes up or down a level. Read by the "Walk to" card's steps
 * (src/nav/route-panel.ts) and the direction HUD. Distances are along the plan's polyline.
 */
export interface LevelChange {
  /** Distance along the route where the climb or descent starts and ends, metres. */
  startM: number;
  endM: number;
  /** Floor height at the end minus at the start, metres (negative going down). */
  riseM: number;
  direction: "up" | "down";
  /** "stairs" when the true floor has risers along it, else "slope" (a ramp or gentle floor). */
  kind: "stairs" | "slope";
  /** Floor points (floor frame, m) where it starts and ends. */
  from: Vec2;
  to: Vec2;
  /** "Go down the stairs (0.8 m)". */
  text: string;
}

export interface LevelChangeOptions {
  /** True floor (m) at a floor point, NaN where unknown: tells stairs from a slope. */
  trueHeightAt?: (xy: Vec2) => number;
}

/**
 * The level changes along a route: stretches where the floor under it (`heightAt`, floor-frame
 * z in metres at a floor point, e.g. the smoothed local floor) climbs or falls with a grade of
 * at least MIN_GRADE over GRADE_WINDOW_M, merged over landings shorter than MERGE_GAP_M, and
 * kept when the height changes by at least LEVEL_CHANGE_MIN_M. In route order.
 */
export function levelChanges(polyline: Vec2[], heightAt: (xy: Vec2) => number, options: LevelChangeOptions = {}): LevelChange[] {
  const points = samples(polyline, SAMPLE_M);
  if (points.length < 2) return [];
  const h = points.map((p) => heightAt(p.xy));
  const half = Math.max(1, Math.round(GRADE_WINDOW_M / 2 / SAMPLE_M));
  const last = points.length - 1;
  // Direction of the floor at each sample: +1 rising, -1 falling, 0 level.
  const sign = points.map((_, k) => {
    const a = Math.max(0, k - half), b = Math.min(last, k + half);
    const run = points[b].s - points[a].s;
    if (run <= 0) return 0;
    const grade = (h[b] - h[a]) / run;
    return grade >= MIN_GRADE ? 1 : grade <= -MIN_GRADE ? -1 : 0;
  });

  // Runs of one direction, merged across short level stretches between runs of the same direction.
  const runs: { a: number; b: number; dir: number }[] = [];
  for (let k = 0; k <= last; k++) {
    if (!sign[k]) continue;
    const previous = runs[runs.length - 1];
    if (previous && previous.dir === sign[k] && (previous.b === k - 1 || (points[k].s - points[previous.b].s <= MERGE_GAP_M && sign.slice(previous.b + 1, k).every((v) => v === 0)))) {
      previous.b = k;
    } else runs.push({ a: k, b: k, dir: sign[k] });
  }

  const out: LevelChange[] = [];
  for (const run of runs) {
    // The window reaches half a window past where the floor really changes: widen, then trim
    // the ends where the floor has not moved yet.
    let a = Math.max(0, run.a - half);
    let b = Math.min(last, run.b + half);
    const low = Math.min(...h.slice(a, b + 1)), high = Math.max(...h.slice(a, b + 1));
    const startH = run.dir > 0 ? low : high, endH = run.dir > 0 ? high : low;
    while (a < b && Math.abs(h[a + 1] - startH) < 0.03 && Math.abs(h[a] - startH) < 0.03) a++;
    while (b > a && Math.abs(h[b - 1] - endH) < 0.03 && Math.abs(h[b] - endH) < 0.03) b--;
    const rise = h[b] - h[a];
    if (Math.abs(rise) < LEVEL_CHANGE_MIN_M || Math.sign(rise) !== run.dir) continue;
    const kind = stairsBetween(points.slice(a, b + 1).map((p) => p.xy), options.trueHeightAt) ? "stairs" : "slope";
    const direction = rise > 0 ? "up" : "down";
    out.push({
      startM: points[a].s,
      endM: points[b].s,
      riseM: rise,
      direction,
      kind,
      from: points[a].xy,
      to: points[b].xy,
      text: `Go ${direction} the ${kind} (${Math.abs(rise).toFixed(1)} m)`,
    });
  }
  return out;
}

/** True when the true floor along these points has at least two risers (steps of RISER_M or more). */
function stairsBetween(points: Vec2[], trueHeightAt: ((xy: Vec2) => number) | undefined): boolean {
  if (!trueHeightAt) return false;
  let risers = 0;
  let previous = NaN;
  for (const xy of points) {
    const z = trueHeightAt(xy);
    if (Number.isNaN(z)) continue;
    if (!Number.isNaN(previous) && Math.abs(z - previous) >= RISER_M) risers++;
    previous = z;
  }
  return risers >= 2;
}

/**
 * The step list of the "Walk to" card: the turn-by-turn steps with each level change put in
 * front of the leg it starts on ("In 2.5 m, go down the stairs (0.8 m)" when it starts
 * further into the leg).
 */
export function stepTexts(steps: RouteStep[], changes: LevelChange[] = []): string[] {
  const out: string[] = [];
  let legStart = 0;
  let next = 0;
  steps.forEach((step, k) => {
    const legEnd = legStart + step.go_m;
    while (next < changes.length && (changes[next].startM < legEnd || k === steps.length - 1)) {
      const into = changes[next].startM - legStart;
      const text = changes[next].text;
      out.push(into >= 0.5 ? `In ${into.toFixed(1)} m, g${text.slice(1)}` : text);
      next++;
    }
    out.push(step.text);
    legStart = legEnd;
  });
  return out;
}
