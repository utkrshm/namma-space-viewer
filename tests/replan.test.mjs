// Planning around what the movement boundary blocks (src/nav/blocked-cells.ts) and going on
// along a re-planned walk without a stop (src/nav/walk-splice.ts).
//
//   npm run test:replan
//
// The collider is simulated: a door leaf or a post the grid does not know about. Following a
// route, the body stops where it would come within its radius of it; that is the contact the
// guided walk reports. The loop must route around it and say there is no way only when none is left.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createWalk, makeGrid } from "../src/nav/kit/navkit.js";
import { BlockedCells, NO_WAY, planAround } from "../src/nav/blocked-cells.ts";
import { ClearPlanner } from "../src/nav/clear-planner.ts";
import { continueWalk, takesReplan, walkSpeedAt } from "../src/nav/walk-splice.ts";

const BODY_M = 0.15;
const CELL = 0.1;

/**
 * A 6 × 3 m room (0.1 m cells) split by a wall at x = 3 m with two doorways the grid knows:
 * door A at y 0.5–1.0 m and door B at y 2.0–2.5 m.
 */
function twoDoorGrid() {
  const nx = 60, ny = 30;
  const walk = new Uint8Array(nx * ny);
  for (let iy = 0; iy < ny; iy++) {
    for (let ix = 0; ix < nx; ix++) {
      const wall = ix === 30 && !(iy >= 5 && iy <= 9) && !(iy >= 20 && iy <= 24);
      const edge = ix === 0 || iy === 0 || ix === nx - 1 || iy === ny - 1;
      walk[iy * nx + ix] = wall || edge ? 0 : 1;
    }
  }
  const clear = Uint8Array.from(walk, (w) => (w ? 3 : 0));
  return { origin_xy: [0, 0], cell: CELL, nx, ny, params: { snap_limit: 0.3, clearance_weight: 1, clearance_preferred: 0.3 }, walk, clear };
}

/** Distance from a point to an axis-aligned box [x0, x1] × [y0, y1]. */
const toBox = ([x, y], [x0, x1, y0, y1]) => Math.hypot(Math.max(x0 - x, 0, x - x1), Math.max(y0 - y, 0, y - y1));

/** A collider made of boxes: following a route every 2 cm, the first spot the body cannot stand. */
function collider(boxes) {
  const blocks = (p) => boxes.some((box) => toBox(p, box) < BODY_M);
  return (route) => {
    let previous = route.polyline[0];
    for (let i = 1; i < route.polyline.length; i++) {
      const [ax, ay] = route.polyline[i - 1];
      const [bx, by] = route.polyline[i];
      const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 0.02));
      for (let k = 1; k <= n; k++) {
        const p = [ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n];
        if (blocks(p)) return { at: previous, target: p };
        previous = p;
      }
    }
    return null;
  };
}

/** Where a polyline crosses the line x = `x` (its y), or null. */
function crossingAt(polyline, x) {
  for (let i = 1; i < polyline.length; i++) {
    const [ax, ay] = polyline[i - 1];
    const [bx, by] = polyline[i];
    if ((ax - x) * (bx - x) <= 0 && ax !== bx) return ay + ((by - ay) * (x - ax)) / (bx - ax);
  }
  return null;
}

/** The planner with what has been learned taken out, as the director builds it. */
function planWith(base, blocked, from, to) {
  return () => (blocked.size ? base.without(blocked) : base).plan(from, to);
}

const DOOR_A_LEAF = [2.95, 3.05, 0.5, 1.0];
const DOOR_B_LEAF = [2.95, 3.05, 2.0, 2.5];

test("learning a contact: cells round where the body was going, on the obstacle's side, wider when known", () => {
  const grid = twoDoorGrid();
  const blocked = new BlockedCells(grid, BODY_M);
  const contact = { at: [1.0, 1.0], target: [1.05, 1.0] };
  const first = blocked.learn(contact);
  assert.ok(first > 0);
  for (let index = 0; index < grid.nx * grid.ny; index++) {
    if (!blocked.has(index)) continue;
    const x = (index % grid.nx + 0.5) * CELL, y = (Math.floor(index / grid.nx) + 0.5) * CELL;
    assert.ok(Math.hypot(x - 1.05, y - 1.0) <= BODY_M + 1e-9, "within the body radius of the target");
    assert.ok(x > 1.0, "beyond where the body stopped");
  }
  const version = blocked.version;
  assert.ok(blocked.learn(contact) > 0, "the same contact again learns a wider circle");
  assert.ok(blocked.version > version);
  assert.ok(blocked.learn(contact) > 0, "and a wider one still");
  assert.equal(blocked.learn(contact), 0, "then it teaches nothing new");
  blocked.clear();
  assert.equal(blocked.size, 0);
});

test("a grid without the learned cells: walk mask and clearance updated, the original untouched", () => {
  const grid = twoDoorGrid();
  grid.penalty = new Float32Array(grid.nx * grid.ny); // the kit's A* cache on the original
  const blocked = new BlockedCells(grid, BODY_M);
  assert.equal(blocked.apply(grid), grid, "nothing learned: the grid itself");
  blocked.learn({ at: [1.0, 1.5], target: [1.05, 1.5] });
  const out = blocked.apply(grid);
  let removed = 0;
  for (let index = 0; index < grid.nx * grid.ny; index++) {
    if (blocked.has(index)) {
      assert.equal(out.walk[index], 0);
      assert.equal(grid.walk[index], 1, "the original keeps its cells");
      removed += 1;
    }
  }
  assert.ok(removed > 0);
  assert.equal(out.penalty, undefined, "no stale A* penalty on the copy");
  // A walkable cell next to the learned ones is now nearer to a blocked cell.
  const ix = 13, iy = 15;
  assert.equal(out.walk[iy * grid.nx + ix], 1);
  assert.ok(out.clear[iy * grid.nx + ix] <= grid.clear[iy * grid.nx + ix]);
  // The nearest free cell skips the learned ones.
  const free = blocked.nearestFree(grid, [1.15, 1.5], 1);
  const freeIndex = Math.floor(free[1] / CELL) * grid.nx + Math.floor(free[0] / CELL);
  assert.ok(!blocked.has(freeIndex) && grid.walk[freeIndex]);
});

test("a door the grid thinks is open but the collider closes: the route goes through the other door", () => {
  const grid = twoDoorGrid();
  const base = new ClearPlanner([grid]);
  const blocked = new BlockedCells(grid, BODY_M);
  const from = [1, 0.75], to = [5, 0.75];
  const direct = base.plan(from, to);
  assert.ok(direct.found && crossingAt(direct.polyline, 3) < 1.0, "without contacts the route takes door A");

  const result = planAround(blocked, planWith(base, blocked, from, to), collider([DOOR_A_LEAF]));
  assert.ok(result.found, result.message);
  const crossing = crossingAt(result.polyline, 3);
  assert.ok(crossing !== null && crossing >= 2.0 && crossing <= 2.5, `it crosses the wall at door B (y = ${crossing})`);
  assert.equal(collider([DOOR_A_LEAF])(result), null, "the final route walks clear of the collider");
  assert.ok(blocked.size > 0 && blocked.size < 200, `learned ${blocked.size} cells`);
});

test("both doors closed: no way, said only after the loop ran out of routes", () => {
  const grid = twoDoorGrid();
  const base = new ClearPlanner([grid]);
  const blocked = new BlockedCells(grid, BODY_M);
  let plans = 0;
  const plan = () => {
    plans += 1;
    return planWith(base, blocked, [1, 0.75], [5, 0.75])();
  };
  const result = planAround(blocked, plan, collider([DOOR_A_LEAF, DOOR_B_LEAF]));
  assert.equal(result.found, false);
  assert.ok(plans > 2, "it tried more than one way before giving up");
  assert.ok(plans <= 65, "and the retries are bounded");
  assert.ok(result.message.length > 20);
  // Every tier is searched with the learned cells: a second tier (the grid as built) is no way out either.
  const twoTiers = new ClearPlanner([grid, grid]);
  const again = new BlockedCells(grid, BODY_M);
  const second = planAround(again, planWith(twoTiers, again, [1, 0.75], [5, 0.75]), collider([DOOR_A_LEAF, DOOR_B_LEAF]));
  assert.equal(second.found, false);
});

test("a contact that teaches nothing new ends the loop", () => {
  const grid = twoDoorGrid();
  const base = new ClearPlanner([grid]);
  const blocked = new BlockedCells(grid, BODY_M);
  // A contact that does not move with the route: once its circles are learned, nothing new.
  const stuck = { at: [2.5, 2.25], target: [2.55, 2.25] };
  const result = planAround(blocked, planWith(base, blocked, [1, 0.75], [5, 0.75]), () => stuck);
  assert.deepEqual(result, NO_WAY);
});

test("house: a post the grid does not know about on the route is walked round", () => {
  const grid = makeGrid(JSON.parse(readFileSync(new URL("./fixtures/house.nav_bundle.json", import.meta.url), "utf8")).grid);
  const queries = JSON.parse(readFileSync(new URL("./fixtures/house.routes.json", import.meta.url), "utf8")).queries;
  const base = new ClearPlanner([grid]);
  let checked = 0;
  for (const query of queries) {
    if (!query.found || query.length_m < 4 || checked >= 5) continue;
    const direct = base.plan(query.from, query.to);
    if (!direct.found) continue;
    // A 0.1 m post in the middle of the route, where the grid has open floor.
    const middle = direct.polyline[Math.floor(direct.polyline.length / 2)];
    const post = [middle[0] - 0.05, middle[0] + 0.05, middle[1] - 0.05, middle[1] + 0.05];
    const blocked = new BlockedCells(grid, BODY_M);
    const result = planAround(blocked, planWith(base, blocked, query.from, query.to), collider([post]));
    if (!result.found) continue; // the post closed a passage the body only just fits through
    assert.equal(collider([post])(result), null);
    checked += 1;
  }
  assert.ok(checked >= 3, `routed round the post on ${checked} routes`);
});

test("a walk planned again part-way goes on at the camera's speed, and stops at the end", () => {
  const grid = twoDoorGrid();
  const shape = createWalk(grid, { found: true, polyline: [[0.5, 0.5], [2.5, 0.5], [2.5, 2.5]], length_m: 4, steps: [], start_cell: [0, 0], goal_cell: [0, 0] }, { cornerRadius: 0.5 });
  const options = { speed: 1.2, accel: 1, lookAhead: 1.2, turnRate: 1.6, startHeading: 0 };
  const walk = continueWalk(shape, { ...options, startSpeed: 1.0 });
  assert.ok(Math.abs(walkSpeedAt(walk, 0) - 1.0) < 0.03, `starts at ${walkSpeedAt(walk, 0)} m/s`);
  assert.deepEqual(walk.at(0).xy, shape.path[0]);
  assert.ok(Math.abs(walk.length_m - shape.length_m) < 1e-9, "the same path as the kit's walk");
  const end = walk.at(walk.duration_s);
  assert.ok(end.done && Math.hypot(end.xy[0] - 2.5, end.xy[1] - 2.5) < 1e-6);
  assert.ok(walkSpeedAt(walk, walk.duration_s) < 0.05, "it slows to a stop");
  let previous = 0;
  let previousHeading = walk.at(0).heading;
  assert.equal(previousHeading, 0);
  for (let t = 0; t <= walk.duration_s; t += 1 / 60) {
    const state = walk.at(t);
    assert.ok(state.s_m >= previous - 1e-9, "never goes back");
    assert.ok(Math.abs(state.heading - previousHeading) <= 1.6 / 60 + 1e-6, "turns within the turn rate");
    previous = state.s_m;
    previousHeading = state.heading;
  }
  // From a standstill it walks like the kit's walk would.
  assert.ok(walkSpeedAt(continueWalk(shape, { ...options, startSpeed: 0 }), 0) < 0.05);

  // Too short to stop at the usual rate: it slows evenly and still ends there.
  const short = createWalk(grid, { found: true, polyline: [[0.5, 0.5], [0.8, 0.5]], length_m: 0.3, steps: [], start_cell: [0, 0], goal_cell: [0, 0] });
  const brake = continueWalk(short, { ...options, startSpeed: 1.2 });
  assert.ok(Math.abs(brake.duration_s - 0.5) < 1e-9);
  assert.ok(Math.abs(brake.at(brake.duration_s).s_m - 0.3) < 1e-9);
});

test("a walk planned again part-way never trades its level-safe route for one across a drop", () => {
  const safe = { length_m: 8 }, safeShorter = { length_m: 6 }, overLedge = { length_m: 5, crossesDrop: true };
  // The usual rules: a different length or a stray takes the new route, the same length does not.
  assert.equal(takesReplan(safe, safeShorter, 8, false, 0.15), true);
  assert.equal(takesReplan(safe, { length_m: 8.1 }, 8, false, 0.15), false);
  assert.equal(takesReplan(safe, { length_m: 8.1 }, 8, true, 0.15), true);
  // A route across a ledge replaces a level-safe one neither for being shorter nor after a stray.
  assert.equal(takesReplan(safe, overLedge, 8, false, 0.15), false);
  assert.equal(takesReplan(safe, overLedge, 8, true, 0.15), false);
  // A walk already across a drop (nothing level-safe was found) takes a better one of either kind.
  assert.equal(takesReplan(overLedge, { length_m: 3, crossesDrop: true }, 5, false, 0.15), true);
  assert.equal(takesReplan(overLedge, safeShorter, 5, true, 0.15), true);
});
