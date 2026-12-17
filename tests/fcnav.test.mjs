// "Walk there" from the stage and the start of the capture on Final capture (an auditorium), with
// the real collider: routes plan level-safe, the walk re-plans round every contact and arrives,
// walks from spots that used to end with "no way" arrive, and the visitor gets along the seat rows
// and up and down the tiers, in free fly and on routes.
//
//   npm run test:fcnav
//
// The walk is the director's (tests/support/guided-walk.mjs runs src/nav/route-search.ts,
// walk-guard.ts, floor-walker.ts and walk-splice.ts against src/scene-boundary.ts and the mesh
// collider, frame by frame). The real-data tests skip when build/assets/final_capture/ is missing.
// Last, the parts on made-up data: the step guard's lead-in, and the reasons given when the scan
// has no way.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { BODY_RADIUS_M } from "../src/body.ts";
import { BlockedCells } from "../src/nav/blocked-cells.ts";
import { ClearPlanner } from "../src/nav/clear-planner.ts";
import { isWalkable } from "../src/nav/kit/navkit.js";
import { levelGrid, levelMap, trueFloorOfCells } from "../src/nav/levels.ts";
import { distanceInCells } from "../src/nav/mesh-grid.ts";
import { RouteSearch } from "../src/nav/route-search.ts";
import { WalkGuard } from "../src/nav/walk-guard.ts";
import { capturePose, flyAlong, loadWalkScene, walkThere } from "./support/guided-walk.mjs";

const DIR = new URL("../build/assets/final_capture/", import.meta.url).pathname;
const skip = !existsSync(`${DIR}nav_bundle.json`) && `no Final capture scene at ${DIR}`;

/**
 * Where to walk from: the capture camera at the start of the video (t = 0, by fire exit 4, on the
 * floor) and on the stage (t = 100 s, 0.3 m up; the video reaches it at 80 s). Where to: doors,
 * fire exits, the lift, the restrooms, and the floor beside the stage (the fire extinguisher by it).
 */
const STARTS = [0, 100];
const PLACES = ["poi-00005", "poi-00022", "poi-00004", "poi-00008", "poi-00015", "poi-00003", "poi-00006", "poi-00019", "poi-00014"];
/**
 * Capture poses from which Walk there used to end with "no way": the boundary's first push left
 * the body inside the mesh (428.8 s), boxed into a cranny (438.8 s), or walled in by the seat rows
 * (1247.5 s, by door 18 on the top tier).
 */
const STUCK = [428.8, 438.8, 1247.5];
/**
 * Seat rows: a point on the tread of a row and the row's heading (degrees, floor frame). The rows
 * run at about 27 degrees; their treads are 0.3 to 0.5 m deep between one row's seat backs and the
 * next row's seats, which stand 0.4 to 1.0 m above the tread.
 */
const ROWS = [[0.36, 0.25, 207], [2.07, -3.09, 27], [1.23, -1.45, 207], [0.8, -0.6, 27]];
/** Places in the rows and on the top tier, for routes (plan points: the scene has no seat POIs). */
const IN_ROWS = [[1.23, -1.45], [0.8, -0.6], [2.07, -3.09], [2.4, -3.7]];

let scene = null;
async function load() {
  scene ??= await loadWalkScene(DIR);
  return scene;
}

/** Quiet the planner's per-plan log lines while `fn` runs. */
function quietly(fn) {
  const info = console.info;
  console.info = () => {};
  try {
    return fn();
  } finally {
    console.info = info;
  }
}

test("final capture: from the start of the video and from the stage, Walk there arrives everywhere, level-safe, re-planning round every contact", { skip }, async () => {
  const s = await load();
  for (const t of STARTS) {
    const pose = capturePose(s, t);
    for (const id of PLACES) {
      const r = quietly(() => walkThere(s, pose.position, pose.quaternion, s.kit.get(id)));
      const what = `t=${t} -> ${s.kit.get(id).label} (${id})`;
      assert.equal(r.message, null, `${what}: ${r.message}`);
      assert.ok(r.arrived && r.offStopM < 0.5, `${what}: arrived ${r.arrived}, ${r.offStopM.toFixed(2)} m from the stop`);
      assert.ok(r.tier < 2 && !r.crossesDrop, `${what}: planned on tier ${r.tier}, level-safe`);
      assert.ok(r.heightDriftM < 0.1, `${what}: the camera's height above the floor changed by ${r.heightDriftM.toFixed(3)} m`);
      console.log(`  ${what}: ${r.seconds.toFixed(1)} s walked, ${r.contacts} contacts, ${r.splices} re-planned routes taken; ${r.levelChanges.join("; ") || "one level"}`);
    }
  }
});

test("final capture: from the stage the route takes the stairs down before going on", { skip }, async () => {
  const s = await load();
  const pose = capturePose(s, 100);
  const r = quietly(() => walkThere(s, pose.position, pose.quaternion, s.kit.get("poi-00003")));
  assert.ok(r.arrived);
  assert.match(r.levelChanges[0] ?? "", /^Go down the (stairs|slope)/, JSON.stringify(r.levelChanges));
});

test("final capture: walks from the capture poses that used to end with 'no way' arrive", { skip }, async () => {
  const s = await load();
  for (const t of STUCK) {
    const pose = capturePose(s, t);
    for (const id of ["poi-00004", "poi-00010"]) {
      const r = quietly(() => walkThere(s, pose.position, pose.quaternion, s.kit.get(id)));
      assert.equal(r.message, null, `t=${t} -> ${id}: ${r.message}`);
      assert.ok(r.arrived, `t=${t} -> ${id}`);
      console.log(`  start t=${t} -> ${id}: ${r.passes} lead-in passes, ${r.contacts} contacts, arrived`);
    }
  }
});

test("final capture: free fly walks along the seat rows, and up and down the tiers", { skip }, async () => {
  const s = await load();
  for (const [x, y, deg] of ROWS) {
    const a = (deg * Math.PI) / 180;
    const r = flyAlong(s, [x, y], [[x + 2 * Math.cos(a), y + 2 * Math.sin(a)]]);
    assert.ok(r.reached || r.travelledM >= 1.8, `along the row from (${x}, ${y}) at ${deg} deg: stopped after ${r.travelledM.toFixed(2)} m at ${r.end.map((v) => v.toFixed(2))}`);
  }
  // Down from the seat rows and the top tier to the floor and back up, along the routes the planner
  // finds (the side aisle's steps and the stairs by door 18).
  const floor = s.kit.floorFromViewerPoint(capturePose(s, 0).position);
  for (const tier of [[1.23, -1.45], [0.8, -0.6], [2.4, -3.7], [3.5, -2.5], [1.6, -4.0]]) {
    for (const [from, to] of [[tier, floor], [floor, tier]]) {
      const plan = quietly(() => s.planner.plan(from, to));
      assert.ok(plan.found);
      const r = flyAlong(s, from, plan.polyline.slice(1));
      assert.ok(r.reached, `free fly ${from.map((v) => v.toFixed(2))} -> ${to.map((v) => v.toFixed(2))}: stopped after ${r.travelledM.toFixed(2)} of ${plan.length_m.toFixed(1)} m at ${r.end.map((v) => v.toFixed(2))}`);
    }
  }
});

test("final capture: routes go into the seat rows, and the walk there arrives", { skip }, async () => {
  const s = await load();
  const pose = capturePose(s, 0);
  for (const point of IN_ROWS) {
    const r = quietly(() => walkThere(s, pose.position, pose.quaternion, point));
    assert.ok(r.arrived && r.message === null, `to ${point}: ${r.message}`);
    assert.ok(!r.crossesDrop, `to ${point}: level-safe`);
    console.log(`  start -> row point ${point}: tier ${r.tier}, ${r.contacts} contacts, arrived; ${r.levelChanges.join("; ")}`);
  }
});

test("final capture: a route the collider closes is walked round, without a stop", { skip }, async () => {
  const s = await load();
  // From the cranny by door 18 the first routes run into the mesh where the grid is open.
  const pose = capturePose(s, 438.8);
  const r = quietly(() => walkThere(s, pose.position, pose.quaternion, s.kit.get("poi-00010")));
  assert.ok(r.contacts > 0, "the collider stopped the walk on the way");
  assert.ok(r.arrived && r.message === null, r.message);
  // Most re-plans are quick (the route's stop); one that falls back to the whole chain takes longer.
  const median = [...r.replanMs].sort((a, b) => a - b)[Math.floor(r.replanMs.length / 2)];
  assert.ok(median < 100, `re-plans took ${r.replanMs.join(", ")} ms`);
});

// ── Made-up data ─────────────────────────────────────────────────────

/** A position the guard moves (THREE.Vector3's copy and clone are all it uses). */
class P {
  constructor(x, y, z) {
    this.x = x;
    this.y = y;
    this.z = z;
  }
  copy(p) {
    this.x = p.x;
    this.y = p.y;
    this.z = p.z;
    return this;
  }
  clone() {
    return new P(this.x, this.y, this.z);
  }
}

test("the step guard: a walk from a free spot learns contacts; from a stuck spot its lead-in passes through until free", () => {
  // A wall at x = 1 that stops every move past it; the body "fits" where x < 0.9 or x > 1.1.
  const wall = (position, target) => {
    position.copy(target);
    if (position.x > 0.85 && position.x < 1.15) position.x = 0.85;
  };
  const guard = new WalkGuard({ move: () => wall, free: (p) => p.x < 0.9 || p.x > 1.1, toFloor: (p) => [p.x, p.z], unitsPerMetre: () => 1 });

  const free = new P(0.5, 1, 0);
  guard.begin(free);
  assert.equal(guard.inLeadIn, false);
  assert.equal(guard.step(free, new P(0.6, 1, 0)), true, "a clear step");
  assert.equal(guard.step(free, new P(0.9, 1, 0)), false, "a step into the wall");
  const contact = guard.takeContact();
  assert.deepEqual(contact.at, [0.85, 0]);

  // Inside the wall: every step is corrected, so the first contact switches to passing through.
  const stuck = new P(1.0, 1, 0);
  guard.begin(stuck);
  assert.equal(guard.inLeadIn, true);
  assert.equal(guard.step(stuck, new P(1.02, 1, 0)), false);
  assert.equal(guard.takeContact(), "pass");
  assert.equal(guard.passingThrough, true);
  assert.equal(guard.step(stuck, new P(1.06, 1, 0)), true);
  assert.equal(stuck.x, 1.06, "passes through");
  guard.step(stuck, new P(1.12, 1, 0));
  assert.equal(guard.inLeadIn, false, "free again: the lead-in is over");
  assert.equal(guard.step(stuck, new P(1.2, 1, 0)), true);

  // Boxed in: the body fits, but no probe step gets out.
  const box = (position, target) => {
    position.copy(target);
    position.x = Math.min(Math.max(position.x, -0.02), 0.02);
    position.z = Math.min(Math.max(position.z, -0.02), 0.02);
  };
  const boxed = new WalkGuard({ move: () => box, free: () => true, toFloor: (p) => [p.x, p.z], unitsPerMetre: () => 1 });
  boxed.begin(new P(0, 1, 0));
  assert.equal(boxed.inLeadIn, true);
});

const CELL = 0.1;
/** A grid whose walkable cells are where `on(x, y)` holds (cell centres, metres). */
function gridOf(nx, ny, on) {
  const walk = new Uint8Array(nx * ny);
  for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) walk[iy * nx + ix] = on((ix + 0.5) * CELL, (iy + 0.5) * CELL) ? 1 : 0;
  return { origin_xy: [0, 0], cell: CELL, nx, ny, params: { snap_limit: 1.0, clearance_weight: 1.0, clearance_preferred: 0.4 }, walk, clear: distanceInCells(walk, nx, ny, new Uint8Array(nx * ny)) };
}
/** The kit calls RouteSearch makes. */
function kitOf(grid) {
  return {
    grid,
    nearestWalkable(xy, limit) {
      let best = null;
      for (let iy = 0; iy < grid.ny; iy++) for (let ix = 0; ix < grid.nx; ix++) {
        if (!grid.walk[iy * grid.nx + ix]) continue;
        const c = [(ix + 0.5) * CELL, (iy + 0.5) * CELL], d = Math.hypot(c[0] - xy[0], c[1] - xy[1]);
        if (d <= (limit ?? Infinity) && (!best || d < best.distance_m)) best = { xy: c, cell: [iy, ix], distance_m: d };
      }
      return best;
    },
  };
}

test("no way: the reason is the scan's (no floor joining, no stairs off a level, or every way tried), not an object nearby", () => {
  // Two rooms with nothing between them.
  const apart = gridOf(60, 30, (x) => x < 2.5 || x > 3.5);
  const search = new RouteSearch(kitOf(apart), new ClearPlanner([apart]), null, new BlockedCells(apart, BODY_RADIUS_M));
  const dest = { point: [5, 1.5], view: null };
  const result = search.planOrExplain(dest, null, [1, 1.5], 0, 0);
  assert.equal(result.found, false);
  assert.match(result.message, /^The scan has no walkable floor joining where you stand and that place/);

  // A platform 0.8 m up with a sheer edge and no stairs: the only way is off the edge.
  const nx = 60, ny = 40;
  const floorAt = (x) => (x < 2 ? 0.8 : 0);
  const grid = gridOf(nx, ny, () => true);
  const t = [];
  const quad = (x0, y0, x1, y1, z) => t.push(x0, y0, z, x1, y0, z, x1, y1, z, x0, y0, z, x1, y1, z, x0, y1, z);
  quad(0, 0, 2, 4, 0.8);
  quad(2, 0, 6, 4, 0);
  const smoothed = new Float32Array(nx * ny).map((_, i) => floorAt(((i % nx) + 0.5) * CELL) * 0.5 + 0.2);
  const map = levelMap(grid, trueFloorOfCells(grid, smoothed, Float32Array.from(t)), new Float32Array(nx * ny).fill(Infinity), BODY_RADIUS_M);
  const planner = new ClearPlanner([levelGrid(grid, map), levelGrid(grid, map), grid], { map, heightAt: ([x]) => floorAt(x), safeTiers: 2 });
  const stage = new RouteSearch(kitOf(grid), planner, null, new BlockedCells(grid, BODY_RADIUS_M));
  const across = stage.planExhaustive({ point: [4, 2], view: null }, null, [1, 2], 0);
  assert.ok(across.found && across.crossesDrop, "only a route over the edge");
  // The walk was stopped at the edge until every way over it was learned: the reason names the drop.
  const blocked = stage.blocked;
  for (let y = 0.05; y < 4; y += 0.1) blocked.learn({ at: [1.8, y], target: [2.05, y] });
  assert.ok(!isWalkable(planner.without(blocked).gridOf(across), 2.05, 2));
  const none = stage.planOrExplain({ point: [4, 2], view: null }, null, [1, 2], 0, 40);
  if (none.found) {
    // Forgetting the learned cells found the way over the edge again; a second stop ends it.
    for (let y = 0.05; y < 4; y += 0.1) blocked.learn({ at: [1.8, y], target: [2.05, y] });
    const after = stage.planOrExplain({ point: [4, 2], view: null }, null, [1, 2], 0, 41);
    assert.equal(after.found, false);
    assert.match(after.message, /^No stairs or ramp off this level towards that place were found in the scan: the only way down is a drop of 0\.8 m/);
  } else assert.match(none.message, /^No stairs or ramp off this level/);
});
