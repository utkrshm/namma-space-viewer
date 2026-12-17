// The kit's grid route (`route` in kit/navkit.js), with typed arrays in place of its Maps and
// array heap: the same search, the same order, the same route, several times faster. A route
// planned again while the visitor moves or a guided walk goes on (src/nav/director.ts, up to ten
// times a second) took up to 50 ms on New Home with the kit's version, enough to drop frames.
//
// What it keeps exactly: the snapped ends (`snap`), the A* step costs (1 or √2 times one plus the
// clearance penalty of the cell stepped into), the octile heuristic with the kit's association,
// the heap order (f, then g, then the cell index; no two entries are equal, so the order does not
// depend on the heap's layout), the strict-improvement rule for parents, the line-of-sight
// smoothing (`smoothCells`) and the polyline, length and steps built from it. The clearance
// penalty is the kit's and is kept on the grid as `penalty`, where the kit keeps it.
//
// Grid: kit/navkit.js (cells [iy, ix], row 0 smallest y). Frames: floor, metres.

import { centreOf, smoothCells, snap, turnSteps, type Grid, type GridRoute, type Vec2 } from "./kit/navkit.js";

// The kit's eight moves [dy, dx, step], in its order.
const MOVES: Array<[number, number, number]> = [[-1, 0, 1], [1, 0, 1], [0, -1, 1], [0, 1, 1], [-1, -1, Math.SQRT2], [-1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [1, 1, Math.SQRT2]];

/** The kit's clearance penalty per cell (`clearancePenalty` in navkit.js), kept on the grid as the kit keeps it. */
function clearancePenalty(g: Grid & { penalty?: Float32Array }): Float32Array {
  if (g.penalty) return g.penalty;
  const pref = Math.fround(Math.max(g.params.clearance_preferred / g.cell, 1)), weight = Math.fround(g.params.clearance_weight);
  const penalty = new Float32Array(g.clear.length);
  for (let i = 0; i < penalty.length; i++) penalty[i] = weight * Math.min(Math.max(Math.fround(1 - Math.fround(g.clear[i] / pref)), 0), 1);
  g.penalty = penalty;
  return penalty;
}

/** Min-heap of (f, g, cell) entries in typed arrays, ordered as the kit's MinHeap. */
class Heap {
  f = new Float64Array(4096);
  g = new Float64Array(4096);
  n = new Int32Array(4096);
  size = 0;

  push(f: number, g: number, n: number): void {
    if (this.size === this.f.length) {
      const grow = <T extends Float64Array | Int32Array>(a: T, make: (length: number) => T): T => {
        const b = make(a.length * 2);
        b.set(a);
        return b;
      };
      this.f = grow(this.f, (k) => new Float64Array(k));
      this.g = grow(this.g, (k) => new Float64Array(k));
      this.n = grow(this.n, (k) => new Int32Array(k));
    }
    const F = this.f, G = this.g, N = this.n;
    let i = this.size++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!(f < F[p] || (f === F[p] && (g < G[p] || (g === G[p] && n < N[p]))))) break;
      F[i] = F[p];
      G[i] = G[p];
      N[i] = N[p];
      i = p;
    }
    F[i] = f;
    G[i] = g;
    N[i] = n;
  }

  /** Remove the smallest entry; its g and cell are left in `topG` and `topN`. */
  topG = 0;
  topN = 0;
  pop(): void {
    const F = this.f, G = this.g, N = this.n;
    this.topG = G[0];
    this.topN = N[0];
    const last = --this.size;
    if (last === 0) return;
    const f = F[last], g = G[last], n = N[last];
    let i = 0;
    for (;;) {
      const l = 2 * i + 1, r = l + 1;
      let m = -1, mf = f, mg = g, mn = n;
      if (l < last && (F[l] < mf || (F[l] === mf && (G[l] < mg || (G[l] === mg && N[l] < mn))))) {
        m = l;
        mf = F[l];
        mg = G[l];
        mn = N[l];
      }
      if (r < last && (F[r] < mf || (F[r] === mf && (G[r] < mg || (G[r] === mg && N[r] < mn))))) m = r;
      if (m < 0) break;
      F[i] = F[m];
      G[i] = G[m];
      N[i] = N[m];
      i = m;
    }
    F[i] = f;
    G[i] = g;
    N[i] = n;
  }
}

// Scratch per search, reused: a cell's best cost and parent count only when its stamp is the
// search's own, so nothing is cleared between searches.
let stamp = new Uint32Array(0);
let bestOf = new Float64Array(0);
let parentOf = new Int32Array(0);
let search = 0;
const heap = new Heap();

/** The kit's A* (`astar` in navkit.js): cells [iy, ix] from start to goal, or null. */
function astar(g: Grid, penalty: Float32Array, start: [number, number], goal: [number, number]): Array<[number, number]> | null {
  const h = g.ny, w = g.nx, cells = h * w, s = start[0] * w + start[1], t = goal[0] * w + goal[1];
  if (stamp.length < cells) {
    stamp = new Uint32Array(cells);
    bestOf = new Float64Array(cells);
    parentOf = new Int32Array(cells);
    search = 0;
  }
  if (++search === 0xffffffff) {
    stamp.fill(0);
    search = 1;
  }
  const id = search, walk = g.walk;
  stamp[s] = id;
  bestOf[s] = 0;
  parentOf[s] = -1;
  heap.size = 0;
  heap.push(0, 0, s);
  while (heap.size) {
    heap.pop();
    const cost = heap.topG, cur = heap.topN;
    if (cur === t) break;
    if (cost > (stamp[cur] === id ? bestOf[cur] : 1e18)) continue;
    const cy = Math.floor(cur / w), cx = cur % w;
    for (let k = 0; k < 8; k++) {
      const move = MOVES[k];
      const dy = move[0], dx = move[1];
      const ny = cy + dy, nx = cx + dx;
      if (ny < 0 || ny >= h || nx < 0 || nx >= w) continue;
      const n = ny * w + nx;
      if (!walk[n]) continue;
      if (dy && dx && !(walk[cy * w + nx] && walk[ny * w + cx])) continue;
      const nc = cost + move[2] * (1 + penalty[n]);
      if (nc < (stamp[n] === id ? bestOf[n] : 1e18)) {
        stamp[n] = id;
        bestOf[n] = nc;
        parentOf[n] = cur;
        const ddy = Math.abs(ny - goal[0]), ddx = Math.abs(nx - goal[1]);
        // The kit's association (heuristic first, then the sum), so f values tie as they do there.
        const heuristic = (ddy + ddx) + (Math.SQRT2 - 2) * Math.min(ddy, ddx);
        heap.push(nc + heuristic, nc, n);
      }
    }
  }
  if (stamp[t] !== id) return null;
  const out: Array<[number, number]> = [];
  for (let cur = t; cur !== -1; cur = parentOf[cur]) out.push([Math.floor(cur / w), cur % w]);
  return out.reverse();
}

/** Shortest walkable route between two floor points: the kit's `route`, the same result. */
export function gridRoute(g: Grid, start: Vec2, goal: Vec2): GridRoute {
  const s = snap(g, start[0], start[1]);
  if (!s) return { found: false, code: "start_unwalkable", reason: "start is not near a walkable cell" } as GridRoute;
  const e = snap(g, goal[0], goal[1]);
  if (!e) return { found: false, code: "goal_unwalkable", reason: "goal is not near a walkable cell" } as GridRoute;
  let cells = astar(g, clearancePenalty(g), s, e);
  if (!cells) return { found: false, code: "disconnected", reason: "goal is not reachable from start" } as GridRoute;
  cells = smoothCells(g, cells);
  const poly = cells.map(([y, x]) => centreOf(g, y, x));
  let length = 0;
  for (let i = 1; i < poly.length; i++) length += Math.hypot(poly[i][0] - poly[i - 1][0], poly[i][1] - poly[i - 1][1]);
  return { found: true, polyline: poly, length_m: length, steps: turnSteps(poly), start_cell: s, goal_cell: e };
}
