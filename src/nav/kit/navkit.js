// navkit.js: points of interest, search, routes and walking for a Gaussian-splat viewer.
//
// A dependency-free ES module (no three.js, no network except the optional `loadBundle`
// fetch). It reads `nav_bundle.json` written by `scripts/export_viewer_bundle.py` and works in
// three coordinate frames; every function says which one it takes and returns.
//
//   floor   x, y metres on the floor (y is "north" on the map), z up in metres, floor z = 0.
//           Right-handed. POIs, rooms, the grid and routes live here.
//   world   SfM / splat world units (what `scene.sog` is stored in, before `viewer_from_world`).
//           world = floor / metres_per_unit @ rotation + origin  (rotation is world -> floor).
//   viewer  three.js space of the web viewer: +y up, floor at y = 0, lengths in "camera
//           heights" (about 1.5 m). viewer = viewer_from_world * world (row-major 4x4 from the
//           viewer's `meta.json`). Pass that matrix to `createNavKit(bundle, {viewerFromWorld})`
//           for an exact mapping; the bundle also carries its own copy.
//
// The search, the planner (A*, line-of-sight smoothing, turn steps) and the polygon helpers are
// the same code as `spacegen/templates/nav_demo.html`, which is checked against the Python
// versions (`spacegen/pois_search.py`, `spacegen/navmap.py`) in `tests/test_viewer_kit.py`.
// Grid cells are [iy, ix] = [row, column]; row 0 has the smallest y; the centre of a cell is
// origin_xy + (ix + 0.5, iy + 0.5) * cell.

export const VERSION = 1;

// ---------------------------------------------------------------------------------------
// Search: the rules of spacegen/pois_search.py (see its docstring).
// ---------------------------------------------------------------------------------------

const STOP = new Set("the a an of to is are where find show me go take my nearest closest for and with please can i you get locate which what there any in inside at near by next on".split(" "));
const FIELD_WEIGHT = {label: 1.0, alias: 0.95, category: 0.7, hint: 0.5, room: 0.5};
const NUMBER_WORDS = {one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10"};
const PLACE = /\b(in|inside|at|near|by|next to)\b/;
const NEAR_WORDS = ["near", "by", "next to"];
const MIN_SCORE = 0.5;

function stem(t) {
  if (t.length <= 3 || t.endsWith("ss") || t.endsWith("us")) return t;
  if (t.endsWith("ies")) return t.slice(0, -3) + "y";
  if (/(ses|xes|ches|shes)$/.test(t)) return t.slice(0, -2);
  return t.endsWith("s") ? t.slice(0, -1) : t;
}

/** Query or document text -> list of stemmed tokens (stop words dropped). */
export function normalise(text) {
  text = text.toLowerCase();
  text = text.replace(new RegExp("\\b(" + Object.keys(NUMBER_WORDS).join("|") + ")\\b", "g"), (m) => NUMBER_WORDS[m]);
  text = text.replace(/\b(\d+)\s*-?\s*(?:seater|seaters|seats|seat)\b/g, "$1seater");
  return (text.match(/[a-z0-9]+/g) || []).filter((t) => !STOP.has(t)).map(stem);
}

function editDistance(a, b) {
  const d = Array.from({length: a.length + 1}, (_, i) => [i, ...new Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] !== b[j - 1] ? 1 : 0));
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
  }
  return d[a.length][b.length];
}

function tokenMatch(q, d) {
  if (q === d) return 1.0;
  if (q.length >= 3 && d.startsWith(q)) return 0.8;
  if (/\d/.test(q + d)) return 0.0;
  const short = Math.min(q.length, d.length);
  if (short < 4) return 0.0;
  const dist = editDistance(q, d);
  if (dist === 1) return 0.7;
  return dist === 2 && short >= 8 ? 0.6 : 0.0;
}

function score(doc, query) {
  let total = 0, bestAny = 0;
  const unmatched = [];
  for (const q of query) {
    let best = 0;
    for (const [field, mult] of Object.entries(FIELD_WEIGHT))
      for (const d of doc.tokens[field] || []) best = Math.max(best, tokenMatch(q, d) * mult);
    total += best;
    bestAny = Math.max(bestAny, best);
    if (best < MIN_SCORE) unmatched.push(q);
  }
  const coverage = total / query.length;
  return [bestAny >= MIN_SCORE && coverage >= MIN_SCORE ? coverage : 0, unmatched];
}

function rank(docs, query) {
  const hits = [];
  for (const doc of docs) {
    const [coverage, unmatched] = score(doc, query);
    if (coverage > 0) hits.push({id: doc.id, type: doc.type, label: doc.label,
      score: Math.round((coverage + 0.05 * doc.confidence) * 1e4) / 1e4, unmatched});
  }
  hits.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return hits;
}

/** Distance in metres from point p = [x, y] to a polygon [[x, y], ...]; 0 when inside. */
export function distanceToPolygon(p, poly) {
  let inside = false, best = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const [x0, y0] = poly[i], [x1, y1] = poly[(i + 1) % poly.length];
    if ((y0 > p[1]) !== (y1 > p[1]) && p[0] < (x1 - x0) * (p[1] - y0) / (y1 - y0) + x0) inside = !inside;
    const dx = x1 - x0, dy = y1 - y0;
    const t = dx === 0 && dy === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - x0) * dx + (p[1] - y0) * dy) / (dx * dx + dy * dy)));
    best = Math.min(best, Math.hypot(p[0] - x0 - t * dx, p[1] - y0 - t * dy));
  }
  return inside ? 0 : best;
}

/**
 * Rank the documents of the bundle's search index (`bundle.search.docs`) for a text query.
 * Returns at most k hits `{id, type: "poi" | "room", label, score, unmatched}`, best first.
 */
export function search(index, query, k = 5) {
  const byId = Object.fromEntries(index.map((d) => [d.id, d]));
  const lowered = query.toLowerCase();
  const re = new RegExp(PLACE.source, "g");
  let m;
  while ((m = re.exec(lowered)) !== null) {
    const what = normalise(lowered.slice(0, m.index)), where = normalise(lowered.slice(m.index + m[0].length));
    if (what.length && where.length) return placeSearch(index, byId, what, where, NEAR_WORDS.includes(m[1]), k);
  }
  const tokens = normalise(query);
  return tokens.length ? rank(index, tokens).slice(0, k) : [];
}

function placeSearch(index, byId, what, where, near, k) {
  const pois = index.filter((d) => d.type === "poi"), rooms = index.filter((d) => d.type === "room");
  const placeRoom = rank(rooms, where), placePoi = placeRoom.length ? [] : rank(pois, where);
  let keep;
  if (placeRoom.length) {
    const room = byId[placeRoom[0].id];
    keep = pois.filter((d) => d.room === room.id || (near && distanceToPolygon(d.xy, room.polygon) <= 2.0));
  } else if (placePoi.length) {
    const anchor = byId[placePoi[0].id], reach = near ? 3.0 : 1.5;
    keep = pois.filter((d) => d.id !== anchor.id && Math.hypot(d.xy[0] - anchor.xy[0], d.xy[1] - anchor.xy[1]) <= reach);
  } else return rank(index, what.concat(where)).slice(0, k);
  return rank(keep, what).slice(0, k);
}

// ---------------------------------------------------------------------------------------
// Grid and planner: the rules of spacegen/navmap.py (route, A*, smoothing, turn steps).
// ---------------------------------------------------------------------------------------

function decodeBytes(text) {
  if (typeof atob === "function") return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
  return new Uint8Array(Buffer.from(text, "base64"));  // old Node without atob
}

/** Undo the run-length coding of the bundle: pairs (value, count) with count in 1..255. */
function unrle(bytes, size) {
  const out = new Uint8Array(size);
  let o = 0;
  for (let i = 0; i + 1 < bytes.length; i += 2) out.fill(bytes[i], o, o + bytes[i + 1]), o += bytes[i + 1];
  if (o !== size) throw new Error(`grid has ${o} cells, expected ${size}`);
  return out;
}

/**
 * Grid object from the bundle's `grid` record: `{origin_xy, cell, ny, nx, params, clear_b64,
 * encoding}`. `clear` is the clearance in cells (uint8, 0 = not walkable); a cell is
 * walkable when its clearance is above 0, which is how `navmap` defines it.
 */
export function makeGrid(g) {
  const size = g.ny * g.nx;
  let clear;
  if (g.clear) clear = g.clear;
  else {
    const raw = decodeBytes(g.clear_b64);
    clear = g.encoding === "rle-base64" ? unrle(raw, size) : raw;
  }
  if (clear.length !== size) throw new Error("grid size does not match ny * nx");
  const walk = g.walk ? g.walk : Uint8Array.from(clear, (v) => (v > 0 ? 1 : 0));
  return {origin_xy: g.origin_xy, cell: g.cell, ny: g.ny, nx: g.nx, params: g.params, walk, clear};
}

/** [iy, ix] of the cell holding floor point (x, y); may lie outside the grid. */
export function cellOf(g, x, y) { return [Math.floor((y - g.origin_xy[1]) / g.cell), Math.floor((x - g.origin_xy[0]) / g.cell)]; }

/** Floor point [x, y] (metres) at the centre of cell (iy, ix). */
export function centreOf(g, iy, ix) { return [g.origin_xy[0] + (ix + 0.5) * g.cell, g.origin_xy[1] + (iy + 0.5) * g.cell]; }

/** True when floor point (x, y) lies in a walkable cell. */
export function isWalkable(g, x, y) {
  const [iy, ix] = cellOf(g, x, y);
  return iy >= 0 && iy < g.ny && ix >= 0 && ix < g.nx && g.walk[iy * g.nx + ix] === 1;
}

/** Nearest walkable cell [iy, ix] within `limit` metres of (x, y), else null. */
export function snap(g, x, y, limit = null) {
  limit = limit === null ? g.params.snap_limit : limit;
  const [iy, ix] = cellOf(g, x, y), r = Math.ceil(limit / g.cell) + 1;
  let best = null, bestD = Infinity;
  for (let cy = Math.max(iy - r, 0); cy < Math.min(iy + r + 1, g.ny); cy++)
    for (let cx = Math.max(ix - r, 0); cx < Math.min(ix + r + 1, g.nx); cx++) {
      if (!g.walk[cy * g.nx + cx]) continue;
      const [px, py] = centreOf(g, cy, cx), d = Math.hypot(px - x, py - y);
      if (d < bestD) { bestD = d; best = [cy, cx]; }
    }
  return best && bestD <= limit ? best : null;
}

class MinHeap {  // ordered by (f, g, node), like Python's tuple heap
  constructor() { this.a = []; }
  less(p, q) { return p[0] < q[0] || (p[0] === q[0] && (p[1] < q[1] || (p[1] === q[1] && p[2] < q[2]))); }
  push(v) {
    const a = this.a; a.push(v); let i = a.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (!this.less(a[i], a[p])) break; [a[i], a[p]] = [a[p], a[i]]; i = p; }
  }
  pop() {
    const a = this.a, top = a[0], last = a.pop();
    if (a.length) {
      a[0] = last; let i = 0;
      for (;;) {
        let m = i; const l = 2 * i + 1, r = l + 1;
        if (l < a.length && this.less(a[l], a[m])) m = l;
        if (r < a.length && this.less(a[r], a[m])) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m], a[i]]; i = m;
      }
    }
    return top;
  }
  get size() { return this.a.length; }
}

const MOVES = [[-1, 0, 1], [1, 0, 1], [0, -1, 1], [0, 1, 1], [-1, -1, Math.SQRT2], [-1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [1, 1, Math.SQRT2]];

function astar(g, penalty, start, goal) {
  const h = g.ny, w = g.nx, s = start[0] * w + start[1], t = goal[0] * w + goal[1];
  const best = new Map([[s, 0]]), parent = new Map([[s, -1]]), heap = new MinHeap();
  heap.push([0, 0, s]);
  while (heap.size) {
    const [, cost, cur] = heap.pop();
    if (cur === t) break;
    if (cost > (best.has(cur) ? best.get(cur) : 1e18)) continue;
    const cy = Math.floor(cur / w), cx = cur % w;
    for (const [dy, dx, step] of MOVES) {
      const ny = cy + dy, nx = cx + dx;
      if (ny < 0 || ny >= h || nx < 0 || nx >= w) continue;
      const n = ny * w + nx;
      if (!g.walk[n]) continue;
      if (dy && dx && !(g.walk[cy * w + nx] && g.walk[ny * w + cx])) continue;
      const nc = cost + step * (1 + penalty[n]);
      if (nc < (best.has(n) ? best.get(n) : 1e18)) {
        best.set(n, nc); parent.set(n, cur);
        const ddy = Math.abs(ny - goal[0]), ddx = Math.abs(nx - goal[1]);
        // Same association as Python (heuristic first, then the sum) so f values tie identically.
        const heuristic = (ddy + ddx) + (Math.SQRT2 - 2) * Math.min(ddy, ddx);
        heap.push([nc + heuristic, nc, n]);
      }
    }
  }
  if (!parent.has(t)) return null;
  const cells = [];
  let cur = t;
  while (cur !== -1) { cells.push([Math.floor(cur / w), cur % w]); cur = parent.get(cur); }
  return cells.reverse();
}

function segmentFree(g, a, b) {
  const ok = (y, x) => y >= 0 && y < g.ny && x >= 0 && x < g.nx && g.walk[y * g.nx + x] === 1;
  const y0 = a[0] + 0.5, x0 = a[1] + 0.5, y1 = b[0] + 0.5, x1 = b[1] + 0.5;
  let cy = Math.floor(y0), cx = Math.floor(x0);
  const ey = Math.floor(y1), ex = Math.floor(x1), dy = y1 - y0, dx = x1 - x0;
  const sy = dy > 0 ? 1 : -1, sx = dx > 0 ? 1 : -1;
  let tY = dy ? ((cy + (sy > 0 ? 1 : 0)) - y0) / dy : Infinity, tX = dx ? ((cx + (sx > 0 ? 1 : 0)) - x0) / dx : Infinity;
  const dY = dy ? Math.abs(1 / dy) : Infinity, dX = dx ? Math.abs(1 / dx) : Infinity;
  if (!ok(cy, cx)) return false;
  const n = Math.abs(ey - cy) + Math.abs(ex - cx) + 2;
  for (let i = 0; i < n; i++) {
    if (cy === ey && cx === ex) return true;
    if (Math.abs(tX - tY) < 1e-12 && tX <= 1.0) {
      if (!(ok(cy + sy, cx) && ok(cy, cx + sx))) return false;
      cy += sy; cx += sx; tX += dX; tY += dY;
    } else if (tX < tY) { cx += sx; tX += dX; } else { cy += sy; tY += dY; }
    if (!ok(cy, cx)) return false;
  }
  return cy === ey && cx === ex;
}

function smooth(g, cells) {
  const out = [cells[0]];
  let anchor = 0, i = 1;
  while (i < cells.length) {
    let far = i;
    for (let j = cells.length - 1; j >= i; j--) if (segmentFree(g, cells[anchor], cells[j])) { far = j; break; }
    out.push(cells[far]); anchor = far; i = far + 1;
  }
  return out;
}

/** Line-of-sight smoothing of a cell path (the planner's own rule), exported for the view route. */
export function smoothCells(g, cells) { return smooth(g, cells); }

/** True when the straight segment between two cells [iy, ix] lies on walkable cells (the planner's own rule). */
export function cellsSegmentFree(g, a, b) { return segmentFree(g, a, b); }

/**
 * Round to `digits` decimals like Python's `round` / `format`: exact ties (only values such as
 * 0.25 that binary floats hold exactly) go to the even digit, where `toFixed` rounds them up.
 */
function roundPy(x, digits) {
  const k = x * 2 ** (digits + 1), p = 10 ** digits;
  if (Number.isInteger(k) && Math.abs(k) % 2 === 1) { const lo = Math.floor(x * p); return (lo % 2 === 0 ? lo : lo + 1) / p; }
  return Number(x.toFixed(digits));
}
const fixedPy = (x, digits) => roundPy(x, digits).toFixed(digits);

/**
 * Turn-by-turn steps of a floor polyline [[x, y], ...]: `{go_m, turn: "left" | "right" |
 * "arrive", turn_deg (positive = left), text}`. Bends under `minTurnDeg` merge legs.
 */
export function turnSteps(poly, minTurnDeg = 25) {
  if (poly.length < 2) return [{go_m: 0, turn: "arrive", turn_deg: 0, text: "You are there"}];
  const merged = [];
  for (let i = 1; i < poly.length; i++) {
    const vx = poly[i][0] - poly[i - 1][0], vy = poly[i][1] - poly[i - 1][1], len = Math.sqrt(vx * vx + vy * vy), head = Math.atan2(vy, vx);  // sqrt, as numpy's norm: hypot can differ in the last bit and flip a rounded length
    if (len < 1e-9) continue;
    if (merged.length) {
      const last = merged[merged.length - 1];
      const delta = ((head - last[1] + 3 * Math.PI) % (2 * Math.PI)) - Math.PI;
      if (Math.abs(delta * 180 / Math.PI) < minTurnDeg) { last[0] += len; continue; }
    }
    merged.push([len, head]);
  }
  return merged.map(([len, head], k) => {
    if (k + 1 < merged.length) {
      const delta = (((merged[k + 1][1] - head + 3 * Math.PI) % (2 * Math.PI)) - Math.PI) * 180 / Math.PI;
      const turn = delta > 0 ? "left" : "right";
      return {go_m: roundPy(len, 2), turn, turn_deg: roundPy(delta, 1), text: `Go ${fixedPy(len, 1)} m, turn ${turn}`};
    }
    return {go_m: roundPy(len, 2), turn: "arrive", turn_deg: 0, text: `Go ${fixedPy(len, 1)} m, you have arrived`};
  });
}

// The Python planner computes the clearance penalty in float32; repeating that keeps equal-cost
// paths and tie-breaks identical on real grids (a Float32Array holds the same values). Cached
// on the grid object, since it does not change.
function clearancePenalty(g) {
  if (g.penalty) return g.penalty;
  const pref = Math.fround(Math.max(g.params.clearance_preferred / g.cell, 1)), weight = Math.fround(g.params.clearance_weight);
  const penalty = new Float32Array(g.clear.length);
  for (let i = 0; i < penalty.length; i++) penalty[i] = weight * Math.min(Math.max(Math.fround(1 - Math.fround(g.clear[i] / pref)), 0), 1);
  g.penalty = penalty;
  return penalty;
}

/**
 * Shortest walkable route between two floor points (metres) on a grid from `makeGrid`.
 * Start and goal snap to the nearest walkable cell within `snap_limit`. Returns
 * `{found: true, polyline, length_m, steps, start_cell, goal_cell}` or
 * `{found: false, code, reason}` with code `start_unwalkable`, `goal_unwalkable` or
 * `disconnected`.
 */
export function route(g, start, goal) {
  const s = snap(g, start[0], start[1]);
  if (!s) return {found: false, code: "start_unwalkable", reason: "start is not near a walkable cell"};
  const e = snap(g, goal[0], goal[1]);
  if (!e) return {found: false, code: "goal_unwalkable", reason: "goal is not near a walkable cell"};
  const penalty = clearancePenalty(g);
  let cells = astar(g, penalty, s, e);
  if (!cells) return {found: false, code: "disconnected", reason: "goal is not reachable from start"};
  cells = smooth(g, cells);
  const poly = cells.map(([y, x]) => centreOf(g, y, x));
  let length = 0;
  for (let i = 1; i < poly.length; i++) length += Math.hypot(poly[i][0] - poly[i - 1][0], poly[i][1] - poly[i - 1][1]);
  return {found: true, polyline: poly, length_m: length, steps: turnSteps(poly), start_cell: s, goal_cell: e};
}

/** The smallest room (by area) whose polygon `polygon_m` holds floor point xy, else null. */
export function roomAt(rooms, xy) {
  const inside = rooms.filter((r) => distanceToPolygon(xy, r.polygon_m) === 0);
  return inside.length ? inside.reduce((a, b) => (a.area_m2 <= b.area_m2 ? a : b)) : null;
}

// ---------------------------------------------------------------------------------------
// Moving on the grid: collision for roaming and a guided walk along a route.
// ---------------------------------------------------------------------------------------

/**
 * Move from floor point `from` towards `to` without entering a blocked cell; a move into an
 * obstacle keeps the part along it (slides), like the viewer's `WalkableArea.move`. The grid
 * already keeps the agent radius from walls. Returns `{xy, blocked, snapped}`: `blocked` is
 * true when the result differs from `to`; `snapped` is true when `from` was not walkable and
 * was first moved to the nearest walkable cell within `snapLimit` (else the point stays put).
 * Steps are at most half a cell, and diagonal steps need both neighbours free, so the path
 * never cuts a corner of a blocked cell.
 */
export function clampMove(g, from, to, snapLimit = 1.0) {
  let x = from[0], y = from[1], snapped = false;
  if (!isWalkable(g, x, y)) {
    const c = snap(g, x, y, snapLimit);
    if (!c) return {xy: [x, y], blocked: true, snapped: false};
    [x, y] = centreOf(g, c[0], c[1]);
    snapped = true;
  }
  const dx = to[0] - x, dy = to[1] - y;
  const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) / (g.cell * 0.5)));
  const sx = dx / steps, sy = dy / steps;
  const free = (px, py) => isWalkable(g, px, py);
  for (let i = 0; i < steps; i++) {
    const nx = x + sx, ny = y + sy;
    const [cy, cx] = cellOf(g, x, y), [ty, tx] = cellOf(g, nx, ny);
    const diagonal = cy !== ty && cx !== tx;
    if (free(nx, ny) && (!diagonal || (free(nx, y) && free(x, ny)))) { x = nx; y = ny; }
    else if (free(nx, y) && sx !== 0) x = nx;
    else if (free(x, ny) && sy !== 0) y = ny;
    else break;
  }
  return {xy: [x, y], blocked: Math.hypot(to[0] - x, to[1] - y) > 1e-9, snapped};
}

function polylineFree(g, a, b) {
  const n = Math.max(2, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / (g.cell * 0.25)) + 1);
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    if (!isWalkable(g, a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)) return false;
  }
  return true;
}

/**
 * Round the corners of a route polyline with quadratic curves so a camera turns smoothly.
 * A corner is rounded over at most `radius` metres on each side (less on short legs) and only
 * when every piece of the curve is on walkable cells; otherwise the corner stays sharp.
 * Returns a denser polyline [[x, y], ...] on walkable cells.
 */
export function roundCorners(g, poly, radius = 0.6) {
  if (poly.length < 3) return poly.map((p) => p.slice());
  const out = [poly[0].slice()];
  for (let i = 1; i < poly.length - 1; i++) {
    const p = poly[i], a = poly[i - 1], b = poly[i + 1];
    const l1 = Math.hypot(p[0] - a[0], p[1] - a[1]), l2 = Math.hypot(b[0] - p[0], b[1] - p[1]);
    const u1 = [(p[0] - a[0]) / l1, (p[1] - a[1]) / l1], u2 = [(b[0] - p[0]) / l2, (b[1] - p[1]) / l2];
    const cross = Math.abs(u1[0] * u2[1] - u1[1] * u2[0]);
    // Each leg is shared with its neighbour corner, so a corner may use up to 45% of a leg.
    let d = Math.min(radius, 0.45 * l1, 0.45 * l2);
    let curve = null;
    if (cross > 0.05 && d > g.cell) {
      for (let tries = 0; tries < 4 && !curve; tries++, d *= 0.5) {
        const p0 = [p[0] - u1[0] * d, p[1] - u1[1] * d], p2 = [p[0] + u2[0] * d, p[1] + u2[1] * d];
        const pts = [];
        for (let k = 0; k <= 10; k++) {
          const t = k / 10, w0 = (1 - t) * (1 - t), w1 = 2 * t * (1 - t), w2 = t * t;
          pts.push([w0 * p0[0] + w1 * p[0] + w2 * p2[0], w0 * p0[1] + w1 * p[1] + w2 * p2[1]]);
        }
        if (pts.every((q, k) => k === 0 || polylineFree(g, pts[k - 1], q)) && isWalkable(g, p0[0], p0[1]) && isWalkable(g, p2[0], p2[1])) curve = pts;
      }
    }
    if (curve) out.push(...curve); else out.push(p.slice());
  }
  out.push(poly[poly.length - 1].slice());
  return out;
}

const wrapAngle = (a) => ((a + 3 * Math.PI) % (2 * Math.PI)) - Math.PI;

/**
 * A guided walk along a route at walking speed.
 *
 * `routeResult` is what `route` returned (floor polyline). `options`: `speed` m/s (1.2),
 * `accel` m/s^2 for starting and stopping (1.0), `cornerRadius` m (0.6), `lookAhead` m (0.8,
 * the camera looks at the path this far ahead), `turnRate` rad/s (2.2, the most the heading
 * may change per second; also applies when `startHeading` differs from the first leg),
 * `startHeading` floor-frame heading in radians at t = 0 (default: first leg).
 *
 * Returns `{duration_s, length_m, path, at(t)}` where `path` is the smoothed floor polyline
 * and `at(t)` is a pure function of time in seconds returning `{t, done, s_m (distance walked),
 * xy (floor, metres), heading (floor frame, radians, 0 = +x, counter-clockwise)}`. All points
 * lie on walkable cells. `NavKit.walk` adds viewer-space position, yaw and look-at.
 */
export function createWalk(g, routeResult, options = {}) {
  const speed = options.speed ?? 1.2, accel = options.accel ?? 1.0, look = options.lookAhead ?? 0.8;
  const turnRate = options.turnRate ?? 2.2;
  if (!routeResult.found) throw new Error("createWalk needs a found route");
  const path = roundCorners(g, routeResult.polyline, options.cornerRadius ?? 0.6);
  const cum = [0];
  for (let i = 1; i < path.length; i++) cum.push(cum[i - 1] + Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]));
  const L = cum[cum.length - 1];

  // Distance walked as a function of time: speed ramps up and down (trapezoid or triangle).
  const ramp = speed / accel, rampDist = 0.5 * speed * ramp;
  let tCruise, vPeak;
  if (L >= 2 * rampDist) { vPeak = speed; tCruise = (L - 2 * rampDist) / speed; }
  else { vPeak = Math.sqrt(L * accel); tCruise = 0; }
  const tRamp = vPeak / accel, duration = L === 0 ? 0 : 2 * tRamp + tCruise;
  const distanceAt = (t) => {
    if (t <= 0) return 0;
    if (t >= duration) return L;
    if (t < tRamp) return 0.5 * accel * t * t;
    if (t < tRamp + tCruise) return 0.5 * vPeak * tRamp + vPeak * (t - tRamp);
    const r = duration - t;
    return L - 0.5 * accel * r * r;
  };
  const pointAt = (s) => {
    s = Math.min(Math.max(s, 0), L);
    let lo = 0, hi = cum.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] <= s) lo = mid; else hi = mid; }
    const span = cum[hi] - cum[lo], f = span > 0 ? (s - cum[lo]) / span : 0;
    return [path[lo][0] + (path[hi][0] - path[lo][0]) * f, path[lo][1] + (path[hi][1] - path[lo][1]) * f];
  };
  const tangentAt = (s) => {
    const a = pointAt(Math.max(s - 0.05, 0)), b = pointAt(Math.min(s + Math.max(look, 0.05), L));
    return Math.hypot(b[0] - a[0], b[1] - a[1]) > 1e-9 ? Math.atan2(b[1] - a[1], b[0] - a[0]) : null;
  };

  // The heading follows the path ahead, but turns no faster than `turnRate`; tabulated once
  // so that at(t) does not depend on call order.
  const dt = 1 / 60, count = Math.ceil(duration / dt) + 1, headings = new Float64Array(count);
  let h = options.startHeading ?? tangentAt(0) ?? 0;
  headings[0] = h;
  for (let i = 1; i < count; i++) {
    const target = tangentAt(distanceAt(i * dt)) ?? h;
    const delta = wrapAngle(target - h), limit = turnRate * dt;
    h += Math.max(-limit, Math.min(limit, delta));
    headings[i] = h;
  }
  const headingAt = (t) => {
    const f = Math.min(Math.max(t, 0) / dt, count - 1), i = Math.floor(f), j = Math.min(i + 1, count - 1);
    return headings[i] + wrapAngle(headings[j] - headings[i]) * (f - i);
  };

  return {
    duration_s: duration, length_m: L, path,
    at(t) {
      const s = distanceAt(t);
      return {t: Math.min(Math.max(t, 0), duration), done: t >= duration, s_m: s, xy: pointAt(s), heading: headingAt(t)};
    },
  };
}

// ---------------------------------------------------------------------------------------
// Coordinate frames: floor <-> world <-> viewer.
// ---------------------------------------------------------------------------------------

function inverse3(m) {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-12) throw new Error("matrix is singular");
  return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det,
    B / det, (a * i - c * g) / det, -(a * f - c * d) / det,
    C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
}

/** Row-major 4x4 `viewer_from_world` -> {m3: 3x3 row-major, t: translation}. */
function affineOf(m16) { return {m3: [m16[0], m16[1], m16[2], m16[4], m16[5], m16[6], m16[8], m16[9], m16[10]], t: [m16[3], m16[7], m16[11]]}; }
const apply3 = (m, v) => [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]];

/**
 * The transforms of a bundle. `bundle.transforms` has `world_to_floor` {rotation (3x3 nested),
 * origin, metres_per_unit} and `viewer_from_world` (16 numbers, row-major, or null) with a
 * `viewer_fallback` {metres_per_viewer_unit}: without a matrix the viewer is assumed to be
 * the floor frame turned y-up, (x, y, z) -> (x, z, -y), in units of `metres_per_viewer_unit`
 * (no spin about up, so only exact when the viewer's builder did not spin the plan).
 */
export function makeFrames(transforms, viewerFromWorld = null) {
  const R = transforms.world_to_floor.rotation.flat(), o = transforms.world_to_floor.origin, mpu = transforms.world_to_floor.metres_per_unit;
  const Rt = [R[0], R[3], R[6], R[1], R[4], R[7], R[2], R[5], R[8]];
  const floorToWorld = (p) => { const q = apply3(Rt, [p[0] / mpu, p[1] / mpu, (p[2] ?? 0) / mpu]); return [q[0] + o[0], q[1] + o[1], q[2] + o[2]]; };
  const worldToFloor = (p) => { const q = apply3(R, [p[0] - o[0], p[1] - o[1], p[2] - o[2]]); return [q[0] * mpu, q[1] * mpu, q[2] * mpu]; };
  const m16 = viewerFromWorld ?? transforms.viewer_from_world ?? null;
  let floorToViewer, viewerToFloor, exact = m16 !== null;
  if (m16) {
    const {m3, t} = affineOf(m16), inv = inverse3(m3);
    floorToViewer = (p) => { const q = apply3(m3, floorToWorld(p)); return [q[0] + t[0], q[1] + t[1], q[2] + t[2]]; };
    viewerToFloor = (p) => worldToFloor(apply3(inv, [p[0] - t[0], p[1] - t[1], p[2] - t[2]]));
  } else {
    const u = transforms.viewer_fallback?.metres_per_viewer_unit ?? 1.5;
    floorToViewer = (p) => [p[0] / u, (p[2] ?? 0) / u, -p[1] / u];
    viewerToFloor = (p) => [p[0] * u, -p[2] * u, p[1] * u];
  }
  const worldToViewer = (p) => floorToViewer(worldToFloor(p));
  const viewerToWorld = (p) => floorToWorld(viewerToFloor(p));
  return {floorToWorld, worldToFloor, floorToViewer, viewerToFloor, worldToViewer, viewerToWorld, exact};
}

// ---------------------------------------------------------------------------------------
// NavKit: one scene's bundle with everything above bound together.
// ---------------------------------------------------------------------------------------

/**
 * Everything the viewer needs for one scene. Build it with `createNavKit(bundle, options)` or
 * `await loadBundle(url, options)`.
 *
 * Positions in viewer space are `[x, y, z]` with y up. Method arguments named `xy` are floor
 * points `[x, y]` in metres unless the method says otherwise.
 */
export class NavKit {
  constructor(bundle, options = {}) {
    if (bundle.schema !== "spacegen.nav_bundle" || bundle.version !== VERSION) throw new Error(`unsupported nav bundle (schema ${bundle.schema}, version ${bundle.version})`);
    this.bundle = bundle;
    this.baseUrl = options.baseUrl ?? "";
    this.grid = makeGrid(bundle.grid);
    this.pois = bundle.pois;
    this.rooms = bundle.rooms;
    this.index = bundle.search.docs;
    this.start_xy_m = bundle.start_xy_m;
    this.frames = makeFrames(bundle.transforms, options.viewerFromWorld ?? null);
    /** True when the viewer-space mapping comes from a real `viewer_from_world` matrix. */
    this.exactViewerSpace = this.frames.exact;
    this.byId = new Map([...this.pois, ...this.rooms].map((x) => [x.id, x]));
    this.eyeHeightM = options.eyeHeightM ?? bundle.transforms.eye_height_m ?? 1.5;
    this.eyeHeightViewer = options.eyeHeightViewer ?? null;
    // Floor metres per viewer unit, measured along the floor (for speeds and radii).
    const a = this.frames.floorToViewer([0, 0, 0]), b = this.frames.floorToViewer([1, 0, 0]);
    this.viewerUnitsPerMetre = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  }

  // -- coordinates ----------------------------------------------------------------------
  /** [x, y, z?] metres -> world units. */
  floorToWorld(p) { return this.frames.floorToWorld(p); }
  /** World units -> [x, y, z] metres. */
  worldToFloor(p) { return this.frames.worldToFloor(p); }
  /** [x, y, z?] metres (z defaults to 0 = floor) -> viewer [x, y, z]. */
  floorToViewer(p) { return this.frames.floorToViewer(p); }
  /** Viewer [x, y, z] -> floor [x, y, z] metres (z = height above the floor). */
  viewerToFloor(p) { return this.frames.viewerToFloor(p); }
  worldToViewer(p) { return this.frames.worldToViewer(p); }
  viewerToWorld(p) { return this.frames.viewerToWorld(p); }

  /** Eye height in viewer units: the override, else `eyeHeightM` converted. */
  eyeHeight() { return this.eyeHeightViewer ?? this.frames.floorToViewer([0, 0, this.eyeHeightM])[1] - this.frames.floorToViewer([0, 0, 0])[1]; }

  /**
   * Floor point [x, y] under a viewer-space point (a ray hit, the camera position, ...):
   * the height is dropped.
   */
  floorFromViewerPoint(p) { const f = this.frames.viewerToFloor(p); return [f[0], f[1]]; }

  /**
   * Where a ray (viewer space, e.g. `raycaster.ray.origin` and `.direction`) meets the floor
   * plane, or the plane `heightM` metres above it. Returns floor [x, y] or null when the ray
   * is parallel to the plane or points away from it. Works without a hit on the splat.
   */
  floorFromRay(origin, direction, heightM = 0) {
    const o = this.frames.viewerToFloor(origin);
    const tip = this.frames.viewerToFloor([origin[0] + direction[0], origin[1] + direction[1], origin[2] + direction[2]]);
    const d = [tip[0] - o[0], tip[1] - o[1], tip[2] - o[2]];
    if (Math.abs(d[2]) < 1e-9) return null;
    const t = (heightM - o[2]) / d[2];
    return t < 0 ? null : [o[0] + d[0] * t, o[1] + d[1] * t];
  }

  /**
   * Affine map floor [x, y] -> viewer plan [x, z] (what the minimap draws): `[a, b, c, d, e, f]`
   * with x = a*fx + c*fy + e and z = b*fx + d*fy + f (the order of `CanvasRenderingContext2D.
   * setTransform` once the plan's own pixel scale is multiplied in).
   */
  planAffine() {
    const f = this.frames.floorToViewer.bind(this.frames), o = f([0, 0, 0]), px = f([1, 0, 0]), py = f([0, 1, 0]);
    return [px[0] - o[0], px[2] - o[2], py[0] - o[0], py[2] - o[2], o[0], o[2]];
  }

  // -- lookup ---------------------------------------------------------------------------
  /** POI or room by id. */
  get(id) { return this.byId.get(id) ?? null; }

  /** Search POIs and rooms; hits are `{id, type, label, score, unmatched, item}`. */
  search(query, k = 5) { return search(this.index, query, k).map((h) => ({...h, item: this.byId.get(h.id)})); }

  /** Room holding floor point xy (smallest by area), else null. */
  roomAt(xy) { return roomAt(this.rooms, xy); }

  /**
   * What is at floor point xy: `{type: "poi", poi, room, distance_m}` for the nearest POI whose
   * footprint is within `toleranceM` (default 0.3 m), else `{type: "room", room}`, else null.
   * Use `floorFromRay` or `floorFromViewerPoint` to get xy from a click.
   */
  pick(xy, toleranceM = 0.3) {
    let best = null;
    for (const poi of this.pois) {
      const foot = poi.box?.footprint_m;
      const d = foot && foot.length >= 3 ? distanceToPolygon(xy, foot) : Math.hypot(xy[0] - poi.centre_m[0], xy[1] - poi.centre_m[1]);
      if (d > toleranceM) continue;
      const c = Math.hypot(xy[0] - poi.centre_m[0], xy[1] - poi.centre_m[1]);
      if (!best || d < best.d || (d === best.d && c < best.c)) best = {d, c, poi};
    }
    const room = this.roomAt(xy);
    if (best) return {type: "poi", poi: best.poi, room: room ?? this.byId.get(best.poi.room) ?? null, distance_m: best.d};
    return room ? {type: "room", room} : null;
  }

  /** Thumbnail URL of a POI (relative to the bundle's folder), or null. */
  thumbnailUrl(poi) { return poi.thumbnail ? this.baseUrl + poi.thumbnail : null; }

  // -- walking --------------------------------------------------------------------------
  /** Nearest walkable cell: `{xy, cell: [iy, ix], distance_m}` within `limitM`, else null. */
  nearestWalkable(xy, limitM = null) {
    const c = snap(this.grid, xy[0], xy[1], limitM);
    if (!c) return null;
    const p = centreOf(this.grid, c[0], c[1]);
    return {xy: p, cell: c, distance_m: Math.hypot(p[0] - xy[0], p[1] - xy[1])};
  }

  isWalkable(xy) { return isWalkable(this.grid, xy[0], xy[1]); }

  /** A place -> floor point. Accepts [x, y], a POI/room object or id (its standing point), `{viewer: [x, y, z]}`. */
  resolvePoint(place) {
    if (Array.isArray(place)) return place;
    if (typeof place === "string") place = this.byId.get(place);
    if (place && place.viewer) return this.floorFromViewerPoint(place.viewer);
    if (place && "standing_point" in place) return place.standing_point ? place.standing_point.xy_m : null;
    return null;
  }

  /**
   * Route between two places (see `resolvePoint`): `{found, ...}` as `route`, plus `polylineViewer`
   * (floor-level points in viewer space), `length_viewer` and the requested and snapped ends.
   * `found: false` carries `code` (`start_unwalkable`, `goal_unwalkable`, `disconnected`,
   * `no_standing_point`) and a `reason` fit to show.
   */
  route(from, to) {
    const a = this.resolvePoint(from), b = this.resolvePoint(to);
    if (!a || !b) return {found: false, code: "no_standing_point", reason: "no walkable point next to this place"};
    const r = route(this.grid, a, b);
    r.from = a;
    r.to = b;
    if (!r.found) return r;
    r.polylineViewer = r.polyline.map(([x, y]) => this.frames.floorToViewer([x, y, 0]));
    r.length_viewer = r.length_m * this.viewerUnitsPerMetre;
    return r;
  }

  /** Move on the grid, sliding along obstacles (see `clampMove`). */
  clampMove(from, to, snapLimitM = 1.0) { return clampMove(this.grid, from, to, snapLimitM); }

  /**
   * Same as `clampMove` with viewer-space positions `[x, y, z]`: the floor position is moved on
   * the grid and the height is kept. Returns `{position: [x, y, z], blocked, snapped}`.
   */
  clampMoveViewer(from, to, snapLimitM = 1.0) {
    const f = this.frames.viewerToFloor(from), t = this.frames.viewerToFloor(to);
    const r = clampMove(this.grid, [f[0], f[1]], [t[0], t[1]], snapLimitM);
    // The height above the floor of `to` is kept.
    return {position: this.frames.floorToViewer([r.xy[0], r.xy[1], t[2]]), blocked: r.blocked, snapped: r.snapped, xy: r.xy};
  }

  /**
   * Where to put the camera to look at a POI or room: `{position, lookAt, yaw, pitch, standing_xy}`
   * in viewer space. The position is the POI's standing point at eye height (the bundle's
   * `view.position_m` when it has one), looking at the object's centre. `yaw` and `pitch` are
   * radians in the viewer's `FlyControls` convention: forward = (-sin yaw cos pitch, sin pitch,
   * -cos yaw cos pitch).
   */
  flyTo(place) {
    const item = typeof place === "string" ? this.byId.get(place) : place;
    if (!item) return null;
    const stand = item.standing_point ? item.standing_point.xy_m : null;
    const centre = item.box ? item.box.centre_m : [item.centre_m[0], item.centre_m[1], this.eyeHeightM * 0.6];
    const view = item.view;
    const eye = this.eyeHeight();
    const base = view ? view.position_m : stand ? [stand[0], stand[1], this.eyeHeightM] : [item.centre_m[0], item.centre_m[1], this.eyeHeightM];
    const target = view ? view.look_at_m : [centre[0], centre[1], centre[2] ?? 0];
    const floorBase = this.frames.floorToViewer([base[0], base[1], 0]);
    const position = [floorBase[0], floorBase[1] + eye, floorBase[2]];
    const lookAt = this.frames.floorToViewer([target[0], target[1], target[2] ?? 0]);
    const d = [lookAt[0] - position[0], lookAt[1] - position[1], lookAt[2] - position[2]], flat = Math.hypot(d[0], d[2]);
    return {position, lookAt, yaw: Math.atan2(-d[0], -d[2]), pitch: Math.atan2(d[1], flat), standing_xy: stand};
  }

  /** Floor-frame heading (radians, 0 = +x, counter-clockwise) of a viewer yaw (FlyControls convention). */
  headingFromYaw(yaw) {
    const o = this.frames.viewerToFloor([0, 0, 0]), f = this.frames.viewerToFloor([-Math.sin(yaw), 0, -Math.cos(yaw)]);
    return Math.atan2(f[1] - o[1], f[0] - o[0]);
  }

  /** Viewer yaw (FlyControls convention) of a floor-frame heading. */
  yawFromHeading(heading) {
    const o = this.frames.floorToViewer([0, 0, 0]), f = this.frames.floorToViewer([Math.cos(heading), Math.sin(heading), 0]);
    return Math.atan2(-(f[0] - o[0]), -(f[2] - o[2]));
  }

  /**
   * A guided walk along a route (the result of `route`), see `createWalk` for options; also
   * `startYaw` (the camera's current yaw) in place of `startHeading`. `at(t)`
   * adds `position` (viewer, at eye height), `yaw` and `pitch` (FlyControls convention), and
   * `lookAt` to the floor-frame fields.
   */
  walk(routeResult, options = {}) {
    const w = createWalk(this.grid, routeResult, options.startYaw === undefined ? options : {...options, startHeading: this.headingFromYaw(options.startYaw)});
    const eye = this.eyeHeight();
    return {
      ...w,
      at: (t) => {
        const s = w.at(t), p = this.frames.floorToViewer([s.xy[0], s.xy[1], 0]);
        const ahead = this.frames.floorToViewer([s.xy[0] + Math.cos(s.heading), s.xy[1] + Math.sin(s.heading), 0]);
        const f = [ahead[0] - p[0], ahead[2] - p[2]], n = Math.hypot(f[0], f[1]) || 1;
        const position = [p[0], p[1] + eye, p[2]];
        return {...s, position, yaw: Math.atan2(-f[0], -f[1]), pitch: 0, lookAt: [position[0] + f[0] / n, position[1], position[2] + f[1] / n]};
      },
    };
  }

  // -- drawing helpers for 2D maps ---------------------------------------------------------
  /**
   * RGBA pixels (length nx * ny * 4, rows top to bottom = north up, i.e. image row r is grid
   * row ny - 1 - r) with walkable cells coloured `rgba` ([r, g, b, a]) and the rest
   * transparent: `new ImageData(new Uint8ClampedArray(px), nx, ny)` then `drawImage` through
   * `planAffine()`.
   */
  walkableRgba(rgba = [60, 200, 140, 90]) {
    const {nx, ny, walk} = this.grid, out = new Uint8ClampedArray(nx * ny * 4);
    for (let iy = 0; iy < ny; iy++) {
      const r = ny - 1 - iy;
      for (let ix = 0; ix < nx; ix++) if (walk[iy * nx + ix]) out.set(rgba, (r * nx + ix) * 4);
    }
    return out;
  }
}

/** Build a NavKit from an already parsed bundle object. Options: `viewerFromWorld` (16 numbers, row-major, from the viewer's meta.json), `baseUrl`, `eyeHeightM`, `eyeHeightViewer`. */
export function createNavKit(bundle, options = {}) { return new NavKit(bundle, options); }

/**
 * Fetch `nav_bundle.json` and build the NavKit. `options.fetch` replaces `globalThis.fetch`;
 * `baseUrl` defaults to the bundle's folder so POI thumbnails resolve.
 */
export async function loadBundle(url, options = {}) {
  const fetcher = options.fetch ?? globalThis.fetch;
  const response = await fetcher(url);
  if (!response.ok) throw new Error(`${url}: ${response.status} ${response.statusText ?? ""}`);
  const bundle = await response.json();
  const baseUrl = options.baseUrl ?? url.slice(0, url.lastIndexOf("/") + 1);
  return new NavKit(bundle, {...options, baseUrl});
}
