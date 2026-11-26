// Route search to a view goal: A* over (walkable cell, walking direction), stopping at the first
// popped state that the goal test accepts.
//
// The cost is kept apart from the goal. Cost of a route, in metres of walking:
//   - each step costs its length, times (1 + a penalty for walking near obstacles): the penalty
//     is `nearWeight` at a wall or furniture edge, falling to 0 at `nearM` from it, so a route does
//     not hug a table edge;
//   - each change of direction costs `turnCostM` per 45 degrees, so a route prefers fewer turns.
// The heuristic is the distance to the POI, less `maxDistanceM` (every goal lies within that
// distance of the POI), so it never overestimates and the first accepted state is the cheapest.
//
// Grid: the navigation grid of `kit/navkit.js` (cells [iy, ix], row 0 smallest y, walkable cells
// only). Frames: floor, metres. Headings: radians, 0 = +x, counter-clockwise.

import { centreOf, snap, type Grid, type Vec2 } from "./kit/navkit.js";

export interface ViewSearchOptions {
  /** Cost of a 45 degree change of direction, metres. */
  turnCostM?: number;
  /** Distance from an obstacle below which walking costs more, metres. */
  nearM?: number;
  /** Extra cost per metre walked right against an obstacle (0 = none). */
  nearWeight?: number;
  /** Look-back distance that defines the heading at a stop, metres. */
  approachM?: number;
  /** Largest distance from the POI at which a goal may lie (heuristic offset), metres. */
  goalReachM?: number;
  /** POI centre (floor xy), for the heuristic. */
  towards?: Vec2;
}

export type ViewSearchResult =
  | { found: true; cells: Array<[number, number]>; approachRad: number; expanded: number }
  | { found: false; code: "start_unwalkable" | "no_view"; expanded: number };

// Eight walking directions, index k = 45 * k degrees counter-clockwise from +x, as [dy, dx, length].
// Index 8 is the "no direction yet" state at the start.
const DIRS: Array<[number, number, number]> = [
  [0, 1, 1],
  [1, 1, Math.SQRT2],
  [1, 0, 1],
  [1, -1, Math.SQRT2],
  [0, -1, 1],
  [-1, -1, Math.SQRT2],
  [-1, 0, 1],
  [-1, 1, Math.SQRT2],
];
const NO_DIR = 8;

/** Turn of a step between two direction indices, in 45-degree units (0..4). */
function turnUnits(a: number, b: number): number {
  const d = Math.abs(a - b) % 8;
  return Math.min(d, 8 - d);
}

/** Walking penalty per cell: 0 far from obstacles, `weight` right against them. */
function nearPenalty(grid: Grid, nearM: number, weight: number): Float64Array {
  const out = new Float64Array(grid.clear.length);
  for (let i = 0; i < out.length; i++) {
    const clearM = grid.clear[i] * grid.cell;
    out[i] = weight * Math.max(0, 1 - clearM / nearM);
  }
  return out;
}

/** Min-heap of [f, state] pairs (ties broken by state index, so runs are repeatable). */
class Heap {
  private readonly keys: number[] = [];
  private readonly values: number[] = [];

  get size(): number {
    return this.keys.length;
  }

  push(key: number, value: number): void {
    const k = this.keys, v = this.values;
    k.push(key);
    v.push(value);
    let i = k.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!(k[i] < k[p] || (k[i] === k[p] && v[i] < v[p]))) break;
      [k[i], k[p]] = [k[p], k[i]];
      [v[i], v[p]] = [v[p], v[i]];
      i = p;
    }
  }

  pop(): [number, number] {
    const k = this.keys, v = this.values;
    const top: [number, number] = [k[0], v[0]];
    const lastKey = k.pop()!, lastValue = v.pop()!;
    if (k.length) {
      k[0] = lastKey;
      v[0] = lastValue;
      let i = 0;
      for (;;) {
        let m = i;
        const l = 2 * i + 1, r = l + 1;
        if (l < k.length && (k[l] < k[m] || (k[l] === k[m] && v[l] < v[m]))) m = l;
        if (r < k.length && (k[r] < k[m] || (k[r] === k[m] && v[r] < v[m]))) m = r;
        if (m === i) break;
        [k[i], k[m]] = [k[m], k[i]];
        [v[i], v[m]] = [v[m], v[i]];
        i = m;
      }
    }
    return top;
  }
}

/**
 * Cheapest walk from `start` (floor metres) to a cell whose stop `accepts(xy, approachRad)`
 * returns true. `startHeading` (radians, or null) is the heading the camera has at the start:
 * it lets the start itself be a goal. The heading at a stop is the direction of the walk over
 * the last `approachM` metres (the start's heading when the walk has not moved).
 */
export function searchView(
  grid: Grid,
  start: Vec2,
  startHeading: number | null,
  accepts: (xy: Vec2, approachRad: number) => boolean,
  options: ViewSearchOptions = {},
): ViewSearchResult {
  const turnCostM = options.turnCostM ?? 0.2;
  const nearM = options.nearM ?? 0.6;
  const nearWeight = options.nearWeight ?? 1.0;
  const approachM = options.approachM ?? 0.5;
  const goalReachM = options.goalReachM ?? 3.0;
  const towards = options.towards ?? start;

  const s0 = snap(grid, start[0], start[1]);
  if (!s0) return { found: false, code: "start_unwalkable", expanded: 0 };
  const w = grid.nx, cells = grid.ny * grid.nx;
  const penalty = nearPenalty(grid, nearM, nearWeight);
  const heuristic = (cell: number): number => {
    const [x, y] = centreOf(grid, Math.floor(cell / w), cell % w);
    return Math.max(0, Math.hypot(x - towards[0], y - towards[1]) - goalReachM);
  };

  const best = new Float64Array(cells * 9).fill(Infinity);
  const parent = new Int32Array(cells * 9).fill(-1);
  const closed = new Uint8Array(cells * 9);
  const heap = new Heap();
  const startCell = s0[0] * w + s0[1];
  const startState = startCell * 9 + NO_DIR;
  best[startState] = 0;
  heap.push(heuristic(startCell), startState);

  // Heading at a state: the direction from the cell `approachM` back along the walk to here.
  const approachOf = (state: number): number | null => {
    const cell = Math.floor(state / 9);
    const x1 = cell % w, y1 = Math.floor(cell / w);
    let back = cell;
    let s = state;
    while (parent[s] !== -1) {
      s = parent[s];
      back = Math.floor(s / 9);
      if (Math.hypot(x1 - (back % w), y1 - Math.floor(back / w)) * grid.cell >= approachM) break;
    }
    if (back === cell) return startHeading;
    return Math.atan2(y1 - Math.floor(back / w), x1 - (back % w));
  };

  let expanded = 0;
  while (heap.size) {
    const [, state] = heap.pop();
    if (closed[state]) continue;
    closed[state] = 1;
    expanded += 1;

    const cell = Math.floor(state / 9);
    const iy = Math.floor(cell / w), ix = cell % w;
    const approach = approachOf(state);
    if (approach !== null) {
      const [x, y] = centreOf(grid, iy, ix);
      if (accepts([x, y], approach)) {
        return { found: true, cells: pathTo(parent, state, w), approachRad: approach, expanded };
      }
    }

    const k = state % 9;
    for (let d = 0; d < 8; d++) {
      const [dy, dx, length] = DIRS[d];
      const ny = iy + dy, nx = ix + dx;
      if (ny < 0 || ny >= grid.ny || nx < 0 || nx >= grid.nx) continue;
      const next = ny * w + nx;
      if (!grid.walk[next]) continue;
      if (dy && dx && !(grid.walk[iy * w + nx] && grid.walk[ny * w + ix])) continue;

      const turn = k === NO_DIR ? 0 : turnUnits(k, d);
      const cost = best[state] + length * (1 + penalty[next]) + turnCostM * turn;
      const ns = next * 9 + d;
      if (cost < best[ns]) {
        best[ns] = cost;
        parent[ns] = state;
        heap.push(cost + heuristic(next), ns);
      }
    }
  }
  return { found: false, code: "no_view", expanded };
}

/** Cells [iy, ix] from the start to a state, following parents. */
function pathTo(parent: Int32Array, state: number, w: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let cur = state;
  while (cur !== -1) {
    const cell = Math.floor(cur / 9);
    out.push([Math.floor(cell / w), cell % w]);
    cur = parent[cur];
  }
  return out.reverse();
}
