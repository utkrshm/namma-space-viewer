// The view search over several goals at once (src/nav/view-search.ts `searchViewLevels`) gives
// what trying each goal in turn gives, and a POI's view plan on New Home runs one search per tier.
//
//   node --test tests/view-search.test.mjs
//
// First on made-up grids with made-up goals, against `searchView` run once per goal. Then on
// New Home's real grid, mesh and POIs (build/assets/house/): the route to a POI's view is the one
// the levels give when tried one by one, and it takes one search of the floor per tier tried
// (each level that no walk met used to cost a whole search; a view plan took about a second).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { BODY_RADIUS_M } from "../src/body.ts";
import { clearPlannerFor, meshSurveyOfKit } from "../src/nav/clear-planner.ts";
import { centreOf, createNavKit, makeGrid } from "../src/nav/kit/navkit.js";
import { SightIndex, parseGlbTriangles } from "../src/nav/sight.ts";
import { RELAXED, ViewGoal } from "../src/nav/view-goal.ts";
import { searchView, searchViewLevels } from "../src/nav/view-search.ts";
import { makeCollider, trianglesFromObject } from "../src/rooms/mesh.ts";
import { viewerFromFloorOf } from "../src/rooms/model.ts";

/** Repeatable random numbers in [0, 1). */
function random(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

/** A grid `n` cells square, 0.1 m cells, with random posts and a wall with a gap. */
function madeUpGrid(rand, n = 40) {
  const walk = new Uint8Array(n * n).fill(1);
  for (let k = 0; k < n * 2; k++) walk[Math.floor(rand() * n * n)] = 0;
  const wallX = Math.floor(n / 2), gap = Math.floor(rand() * (n - 4)) + 2;
  for (let iy = 0; iy < n; iy++) if (Math.abs(iy - gap) > 1) walk[iy * n + wallX] = 0;
  const clear = Uint8Array.from(walk, (w) => (w ? 3 : 0));
  return { origin_xy: [0, 0], cell: 0.1, nx: n, ny: n, walk, clear, params: { snap_limit: 1 } };
}

/**
 * A made-up goal: a disc of the floor where stops may be (`mayAccept`), and in it the cells a
 * hash lets through, for headings within `fov` of a direction.
 */
function madeUpGoal(rand) {
  const centre = [rand() * 4, rand() * 4], radius = 0.2 + rand() * 1.2;
  const facing = rand() * 2 * Math.PI, fov = 0.3 + rand() * 3;
  const salt = Math.floor(rand() * 1000);
  const inDisc = (xy) => Math.hypot(xy[0] - centre[0], xy[1] - centre[1]) <= radius;
  let asked = 0;
  return {
    mayAccept: inDisc,
    accepts: (xy, approach) => {
      asked += 1;
      if (!inDisc(xy)) throw new Error("accepts was asked about a cell its mayAccept turns down");
      const d = Math.abs(((approach - facing + 3 * Math.PI) % (2 * Math.PI)) - Math.PI);
      return d <= fov && (Math.round(xy[0] * 10) * 31 + Math.round(xy[1] * 10) * 17 + salt) % 5 === 0;
    },
    get asked() {
      return asked;
    },
  };
}

test("several goals in one search: the first goal any walk meets, and the walk searchView gives for it", () => {
  const rand = random(7);
  let levelsSeen = new Set();
  for (let trial = 0; trial < 120; trial++) {
    const grid = madeUpGrid(rand);
    let start;
    do start = [rand() * 4, rand() * 4];
    while (!grid.walk[Math.floor(start[1] / 0.1) * grid.nx + Math.floor(start[0] / 0.1)]);
    const heading = trial % 3 === 0 ? null : rand() * 2 * Math.PI;
    const towards = [rand() * 4, rand() * 4];
    const goals = Array.from({ length: 1 + (trial % 5) }, () => madeUpGoal(rand));

    // One by one, as the planner used to: the first goal with a walk.
    let expected = { found: false, code: "no_view" };
    for (let g = 0; g < goals.length; g++) {
      const one = searchView(grid, start, heading, goals[g].accepts, { towards, mayAccept: goals[g].mayAccept });
      if (one.found) {
        expected = { found: true, level: g, cells: one.cells, approachRad: one.approachRad };
        break;
      }
    }
    const together = searchViewLevels(grid, start, heading, goals, { towards });
    assert.equal(together.found, expected.found, `trial ${trial}`);
    if (expected.found) {
      assert.equal(together.level, expected.level, `trial ${trial}`);
      assert.deepEqual(together.cells, expected.cells, `trial ${trial}`);
      assert.equal(together.approachRad, expected.approachRad, `trial ${trial}`);
      levelsSeen.add(expected.level);
    } else {
      assert.equal(together.code, expected.code);
    }
  }
  // The made-up goals reach first, later and no goal at all.
  assert.ok(levelsSeen.has(0) && [...levelsSeen].some((level) => level > 0), [...levelsSeen].join(","));
});

test("mayAccept: cells it turns down are never offered to accepts, and the walk is the same without it", () => {
  const rand = random(11);
  for (let trial = 0; trial < 40; trial++) {
    const grid = madeUpGrid(rand);
    const start = centreOf(grid, 2, 2);
    grid.walk[2 * grid.nx + 2] = 1;
    const goal = madeUpGoal(rand);
    const plain = searchView(grid, start, 0.5, (xy, a) => goal.mayAccept(xy) && goal.accepts(xy, a), { towards: [2, 2] });
    const filtered = searchView(grid, start, 0.5, goal.accepts, { towards: [2, 2], mayAccept: goal.mayAccept });
    assert.equal(filtered.found, plain.found);
    if (plain.found) {
      assert.deepEqual(filtered.cells, plain.cells);
      assert.equal(filtered.approachRad, plain.approachRad);
    }
  }
});

// ── New Home ───────────────────────────────────────────────────────────

const HOUSE = new URL("../build/assets/house/", import.meta.url).pathname;

async function loadHouse() {
  const bundle = JSON.parse(readFileSync(`${HOUSE}nav_bundle.json`, "utf8"));
  const meta = JSON.parse(readFileSync(`${HOUSE}meta.json`, "utf8"));
  const kit = createNavKit(bundle, { viewerFromWorld: meta.viewer_from_world });
  const buf = readFileSync(`${HOUSE}collider.glb`);
  const gltf = await new GLTFLoader().parseAsync(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), "");
  const matrix = viewerFromFloorOf(kit);
  const all = trianglesFromObject(gltf.scene, matrix);
  const collider = makeCollider(all, { viewerFromFloor: matrix });
  const survey = meshSurveyOfKit(kit, collider.triangles, all);
  const planner = clearPlannerFor(kit, survey.clear, BODY_RADIUS_M, survey.levels);
  const glb = readFileSync(`${HOUSE}mesh_web.glb`);
  const sight = new SightIndex(parseGlbTriangles(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength)));
  return { kit, planner, sight };
}

/** The view target of a POI, as the director makes it (src/nav/director.ts viewTargetOf). */
function viewTargetOf(kit, poi) {
  const room = kit.rooms.find((r) => r.id === poi.room);
  const box = poi.box;
  return {
    id: poi.id,
    centre: poi.centre_m,
    box: box.size_m && box.yaw_rad !== undefined ? { centre: box.centre_m ?? poi.centre_m, size: box.size_m, yawRad: box.yaw_rad } : null,
    room: room ? room.polygon_m : null,
  };
}

test("New Home: a POI's view plan is one search per tier and the route the levels give one by one", async () => {
  const { kit, planner, sight } = await loadHouse();
  const quiet = console.info;
  console.info = () => {};
  try {
    const start = kit.nearestWalkable(kit.rooms.find((r) => r.standing_point).standing_point.xy_m, 1.5).xy;
    const cells = kit.grid.nx * kit.grid.ny;
    // The table and the mirror: no walk meets the strictest level, so it was searched in full
    // and then the next level searched again; the sink: the strictest level is met.
    for (const id of ["table-x+5y+7", "mirror-x+7y+0", "sink-x+4y-8"]) {
      const poi = kit.get(id);
      const point = kit.resolvePoint(poi);
      const goals = () => RELAXED.map((level) => new ViewGoal(sight, viewTargetOf(kit, poi), level.rules, (xy) => planner.walkable(xy)));
      const started = performance.now();
      const plan = planner.planToView(start, goals(), 0.7, point, RELAXED.map((level) => level.relaxed));
      const ms = performance.now() - started;
      const { searches, expanded } = planner.lastViewWork;
      assert.ok(plan.found, id);
      assert.equal(searches, planner.tierOfPlan(plan) + 1, `${id}: one view search per tier tried`);
      assert.ok(expanded <= searches * cells * 9, `${id}: ${expanded} states for ${cells} cells`);

      // The levels one by one on the plan's tier, as the planner used to try them.
      const tier = planner["tiers"][planner.tierOfPlan(plan)];
      const oneByOne = goals();
      let expected = null, level = 0;
      for (; level < oneByOne.length && !expected; level++) {
        const one = tier.planToView(start, oneByOne[level], 0.7);
        if (one.found) expected = one;
      }
      assert.ok(expected, id);
      assert.equal(planner.lastGoal.level, level - 1, `${id}: rule level`);
      assert.deepEqual(plan.polyline, expected.polyline, `${id}: the same route`);
      assert.deepEqual(plan.view, expected.view, `${id}: the same stop and view`);
      console.log(`  ${id}: rule level ${planner.lastGoal.level}, ${plan.length_m.toFixed(2)} m, ${searches} search(es), ${expanded} states, ${ms.toFixed(0)} ms`);
    }
  } finally {
    console.info = quiet;
  }
});
