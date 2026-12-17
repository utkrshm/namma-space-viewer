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
  /**
   * A test of the stop alone that every stop `accepts` takes passes, whatever the heading (the
   * goal's distance, room and front-face rules). Cells that fail it are never offered to
   * `accepts`, and their heading is not worked out: most cells of a search fail it, and a search
   * that finds no view visits every state. Asked once per cell.
   */
  mayAccept?: (xy: Vec2) => boolean;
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

/**
 * Min-heap of (f, state) pairs, ties broken by state index, so runs are repeatable. A state is
 * pushed again only with a lower cost, so no two entries are equal and the pop order does not
 * depend on how the heap is laid out. Typed arrays that grow: a search that finds no view pushes
 * a few million entries.
 */
class Heap {
  private keys = new Float64Array(1024);
  private values = new Int32Array(1024);
  size = 0;

  push(key: number, value: number): void {
    if (this.size === this.keys.length) {
      const keys = new Float64Array(this.size * 2), values = new Int32Array(this.size * 2);
      keys.set(this.keys);
      values.set(this.values);
      this.keys = keys;
      this.values = values;
    }
    const k = this.keys, v = this.values;
    let i = this.size++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!(key < k[p] || (key === k[p] && value < v[p]))) break;
      k[i] = k[p];
      v[i] = v[p];
      i = p;
    }
    k[i] = key;
    v[i] = value;
  }

  /** Remove the smallest entry and return its state. */
  pop(): number {
    const k = this.keys, v = this.values;
    const top = v[0];
    const n = --this.size;
    if (n > 0) {
      const key = k[n], value = v[n];
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = -1, mk = key, mv = value;
        if (l < n && (k[l] < mk || (k[l] === mk && v[l] < mv))) {
          m = l;
          mk = k[l];
          mv = v[l];
        }
        if (r < n && (k[r] < mk || (k[r] === mk && v[r] < mv))) m = r;
        if (m < 0) break;
        k[i] = k[m];
        v[i] = v[m];
        i = m;
      }
      k[i] = key;
      v[i] = value;
    }
    return top;
  }
}

/** One goal of a search over several (view-goal.ts `RELAXED` levels): its test and its heading-free pre-test. */
export interface ViewSearchGoal {
  accepts: (xy: Vec2, approachRad: number) => boolean;
  /** See `ViewSearchOptions.mayAccept`. */
  mayAccept?: (xy: Vec2) => boolean;
}

export type ViewSearchLevelsResult =
  | { found: true; level: number; cells: Array<[number, number]>; approachRad: number; expanded: number }
  | { found: false; code: "start_unwalkable" | "no_view"; expanded: number };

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
  const result = searchViewLevels(grid, start, startHeading, [{ accepts, mayAccept: options.mayAccept }], options);
  return result.found ? { found: true, cells: result.cells, approachRad: result.approachRad, expanded: result.expanded } : result;
}

/**
 * `searchView` for several goals at once, best first: the first goal that any walk reaches, and
 * the walk `searchView` would give for it alone. The goals do not change the search's costs or
 * its order, only where it stops, so one search serves them all. A first goal that no walk meets
 * (a search of every state) then costs one search for all the goals instead of one each.
 * `options.mayAccept` is not used: each goal brings its own.
 */
export function searchViewLevels(
  grid: Grid,
  start: Vec2,
  startHeading: number | null,
  goals: ViewSearchGoal[],
  options: ViewSearchOptions = {},
): ViewSearchLevelsResult {
  const turnCostM = options.turnCostM ?? 0.2;
  const nearM = options.nearM ?? 0.6;
  const nearWeight = options.nearWeight ?? 1.0;
  const approachM = options.approachM ?? 0.5;
  const goalReachM = options.goalReachM ?? 3.0;
  const towards = options.towards ?? start;

  const s0 = snap(grid, start[0], start[1]);
  if (!s0 || goals.length === 0) return { found: false, code: s0 ? "no_view" : "start_unwalkable", expanded: 0 };
  const w = grid.nx, h = grid.ny, cells = h * w;
  const walkable = grid.walk;
  const penalty = nearPenalty(grid, nearM, nearWeight);
  const [ox, oy] = grid.origin_xy;
  // The heuristic per cell, worked out once (NaN: not yet), with the same arithmetic as centreOf.
  const heuristics = new Float64Array(cells).fill(NaN);
  const heuristic = (cell: number): number => {
    let value = heuristics[cell];
    if (value !== value) {
      const x = ox + ((cell % w) + 0.5) * grid.cell, y = oy + (Math.floor(cell / w) + 0.5) * grid.cell;
      value = heuristics[cell] = Math.max(0, Math.hypot(x - towards[0], y - towards[1]) - goalReachM);
    }
    return value;
  };

  const best = new Float64Array(cells * 9).fill(Infinity);
  const parent = new Int32Array(cells * 9).fill(-1);
  const closed = new Uint8Array(cells * 9);
  // Per goal and cell: 0 not asked yet, 1 may be a stop, 2 cannot be one (`mayAccept`).
  const may = goals.map((goal) => (goal.mayAccept ? new Uint8Array(cells) : null));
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

  // The first goal is tested as the search goes and stops it. The others are only needed when
  // no walk meets it, so the states they may accept (their `mayAccept`) are kept in the order
  // they are popped and tested after the search: in that order, the first one a goal accepts is
  // the stop `searchView` would give for that goal alone. (The heuristic is consistent, so a
  // popped state's cost and walk, and so its heading, never change afterwards.)
  const later: number[] = [];
  const mayAt = (g: number, cell: number): boolean => {
    const mask = may[g];
    if (!mask) return true;
    if (mask[cell] === 0) mask[cell] = goals[g].mayAccept!(centreOf(grid, Math.floor(cell / w), cell % w) as Vec2) ? 1 : 2;
    return mask[cell] === 1;
  };
  let expanded = 0;
  while (heap.size) {
    const state = heap.pop();
    if (closed[state]) continue;
    closed[state] = 1;
    expanded += 1;

    const cell = Math.floor(state / 9);
    const iy = Math.floor(cell / w), ix = cell % w;
    if (mayAt(0, cell)) {
      const approach = approachOf(state);
      if (approach !== null && goals[0].accepts(centreOf(grid, iy, ix) as Vec2, approach)) {
        return { found: true, level: 0, cells: pathTo(parent, state, w), approachRad: approach, expanded };
      }
    }
    for (let g = 1; g < goals.length; g++) {
      if (mayAt(g, cell)) {
        later.push(state);
        break;
      }
    }

    const k = state % 9;
    const base = best[state];
    for (let d = 0; d < 8; d++) {
      const dir = DIRS[d];
      const dy = dir[0], dx = dir[1];
      const ny = iy + dy, nx = ix + dx;
      if (ny < 0 || ny >= h || nx < 0 || nx >= w) continue;
      const next = ny * w + nx;
      if (!walkable[next]) continue;
      if (dy && dx && !(walkable[iy * w + nx] && walkable[ny * w + ix])) continue;

      const turn = k === NO_DIR ? 0 : turnUnits(k, d);
      const cost = base + dir[2] * (1 + penalty[next]) + turnCostM * turn;
      const ns = next * 9 + d;
      if (cost < best[ns]) {
        best[ns] = cost;
        parent[ns] = state;
        heap.push(cost + heuristic(next), ns);
      }
    }
  }
  // Headings of the kept states, worked out when first needed (NaN: not yet; null is kept as NaN too, and asked again).
  const approaches = new Float64Array(later.length).fill(NaN);
  for (let g = 1; g < goals.length; g++) {
    for (let i = 0; i < later.length; i++) {
      const state = later[i], cell = Math.floor(state / 9);
      if (!mayAt(g, cell)) continue;
      let approach: number | null = approaches[i];
      if (approach !== approach) approach = approachOf(state);
      if (approach === null) continue;
      approaches[i] = approach;
      if (goals[g].accepts(centreOf(grid, Math.floor(cell / w), cell % w) as Vec2, approach)) {
        return { found: true, level: g, cells: pathTo(parent, state, w), approachRad: approach, expanded };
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
