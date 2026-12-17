// Route planning across floor levels (src/nav/levels.ts, src/nav/clear-planner.ts): routes go down
// stairs, never off a stage edge or a tier wall.
//
//   node --test tests/levels.test.mjs
//
// First on a made-up scene: a platform 0.8 m high, stairs down from it in one strip, a sheer edge
// everywhere else, and spacegen-like walkable cells that leave out a band at the level change.
// Then on the real Auditorium bundle and collider mesh (build/assets/auditorium/, skipped when
// missing): from the stage to the floor in front of it, the aisle, the entrance and an exit door.
// Last, a scene without local floors (New Home) keeps its old planner exactly.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { BODY_RADIUS_M } from "../src/body.ts";
import { FloorHeights, LOCAL_FLOOR_STEP_M } from "../src/floor-height.ts";
import { ClearPlanner, clearPlannerFor, meshClearanceOfKit, meshSurveyOfKit } from "../src/nav/clear-planner.ts";
import { createNavKit, isWalkable } from "../src/nav/kit/navkit.js";
import { LEDGE_STEP_M, crossesLedge, floorOfCell, levelChanges, levelGrid, levelMap, stepTexts, trueFloorOfCells } from "../src/nav/levels.ts";
import { distanceInCells } from "../src/nav/mesh-grid.ts";
import { RoutePlanner } from "../src/nav/planner.ts";
import { makeCollider, trianglesFromObject } from "../src/rooms/mesh.ts";
import { viewerFromFloorOf } from "../src/rooms/model.ts";

/** Points along a floor polyline every `step` metres. */
function* along(polyline, step = 0.025) {
  for (let i = 1; i < polyline.length; i++) {
    const [ax, ay] = polyline[i - 1];
    const [bx, by] = polyline[i];
    const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / step));
    for (let k = 0; k <= n; k++) yield [ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n];
  }
}

/** Every 4-neighbour pair of walkable cells is at most a step apart on the level map's floor. */
function assertNoLedgeBetweenNeighbours(grid, floor) {
  let worst = 0;
  for (let iy = 0; iy < grid.ny; iy++) {
    for (let ix = 0; ix < grid.nx; ix++) {
      const i = iy * grid.nx + ix;
      if (!grid.walk[i]) continue;
      for (const j of [ix + 1 < grid.nx ? i + 1 : -1, iy + 1 < grid.ny ? i + grid.nx : -1]) {
        if (j >= 0 && grid.walk[j]) worst = Math.max(worst, Math.abs(floor[i] - floor[j]));
      }
    }
  }
  assert.ok(worst <= LEDGE_STEP_M, `walkable neighbours ${worst.toFixed(2)} m apart`);
}

// ── A made-up scene ────────────────────────────────────────────────────

const CELL = 0.1;
const NX = 60, NY = 40; // 6 m x 4 m
const PLATFORM_M = 0.8;
const STAIRS = { y0: 2.8, y1: 3.6, x0: 2.0, tread: 0.3, riser: 0.2 }; // three treads, four risers

/** True floor of the made-up scene at floor point (x, y). */
function sceneFloor(x, y) {
  if (x < STAIRS.x0) return PLATFORM_M;
  if (y >= STAIRS.y0 && y < STAIRS.y1) return Math.max(0, PLATFORM_M - STAIRS.riser * (1 + Math.floor((x - STAIRS.x0) / STAIRS.tread)));
  return 0;
}

function sceneTriangles() {
  const t = [];
  const quad = (x0, y0, x1, y1, z) => t.push(x0, y0, z, x1, y0, z, x1, y1, z, x0, y0, z, x1, y1, z, x0, y1, z);
  quad(0, 0, STAIRS.x0, 4, PLATFORM_M);
  for (let k = 0; k < 3; k++) quad(STAIRS.x0 + k * STAIRS.tread, STAIRS.y0, STAIRS.x0 + (k + 1) * STAIRS.tread, STAIRS.y1, PLATFORM_M - STAIRS.riser * (k + 1));
  quad(STAIRS.x0, 0, 6, STAIRS.y0, 0);
  quad(STAIRS.x0, STAIRS.y1, 6, 4, 0);
  quad(STAIRS.x0 + 3 * STAIRS.tread, STAIRS.y0, 6, STAIRS.y1, 0);
  // The platform's sheer edge: vertical, so never taken for floor.
  t.push(2, 0, 0, 2, 2.8, 0, 2, 2.8, PLATFORM_M, 2, 0, 0, 2, 2.8, PLATFORM_M, 2, 0, PLATFORM_M);
  return Float32Array.from(t);
}

/** Spacegen-like grid: walkable everywhere but a band around the level change (`band` false: everywhere). */
function sceneGrid(band = true) {
  const walk = new Uint8Array(NX * NY);
  for (let iy = 0; iy < NY; iy++) for (let ix = 0; ix < NX; ix++) walk[iy * NX + ix] = band && ix >= 18 && ix < 24 ? 0 : 1;
  return {
    origin_xy: [0, 0],
    cell: CELL,
    nx: NX,
    ny: NY,
    params: { snap_limit: 1.0, clearance_weight: 1.0, clearance_preferred: 0.4 },
    walk,
    clear: distanceInCells(walk, NX, NY, new Uint8Array(NX * NY)),
  };
}

/** The smoothed floor the bundle would carry: a 0.7 m box blur of the true floor (no cliff left). */
function sceneSmoothed() {
  const out = new Float32Array(NX * NY);
  for (let iy = 0; iy < NY; iy++) {
    for (let ix = 0; ix < NX; ix++) {
      let sum = 0, n = 0;
      for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
        const y = Math.min(NY - 1, Math.max(0, iy + dy)), x = Math.min(NX - 1, Math.max(0, ix + dx));
        sum += sceneFloor((x + 0.5) * CELL, (y + 0.5) * CELL);
        n++;
      }
      out[iy * NX + ix] = sum / n;
    }
  }
  return out;
}

const smoothedAt = (smoothed) => ([x, y]) => {
  const ix = Math.min(NX - 1, Math.max(0, Math.floor(x / CELL))), iy = Math.min(NY - 1, Math.max(0, Math.floor(y / CELL)));
  return smoothed[iy * NX + ix];
};

const UPPER = [1.0, 1.0]; // on the platform
const LOWER = [4.0, 1.0]; // on the floor below, straight across the edge

test("made-up scene: the true floor comes from the up-facing triangles only", () => {
  const grid = sceneGrid();
  const floor = trueFloorOfCells(grid, sceneSmoothed(), sceneTriangles());
  for (let iy = 0; iy < NY; iy++) {
    for (let ix = 0; ix < NX; ix++) {
      const want = sceneFloor((ix + 0.5) * CELL, (iy + 0.5) * CELL);
      assert.ok(Math.abs(floor[iy * NX + ix] - want) < 1e-5, `cell ${ix},${iy}: ${floor[iy * NX + ix]} instead of ${want}`);
    }
  }
});

test("made-up scene: the route goes down the stairs, not off the edge", () => {
  const grid = sceneGrid();
  const smoothed = sceneSmoothed();
  const trueFloor = trueFloorOfCells(grid, smoothed, sceneTriangles());
  const map = levelMap(grid, trueFloor, new Float32Array(NX * NY).fill(Infinity), BODY_RADIUS_M);
  assert.ok(map.bridgeCount > 0 && map.ledgeCount > 0, `${map.bridgeCount} bridge cells, ${map.ledgeCount} ledge cells`);

  // Spacegen's cells alone do not join the levels; with every cell walkable the route steps off the edge.
  assert.equal(new RoutePlanner(grid).plan(UPPER, LOWER).found, false);
  const direct = new RoutePlanner(sceneGrid(false)).plan(UPPER, LOWER);
  assert.ok(direct.found && crossesLedge(grid, trueFloor, direct.polyline), "the plain route crosses the edge");

  const levels = levelGrid(grid, map);
  assertNoLedgeBetweenNeighbours(levels, map.floor);
  const plan = new RoutePlanner(levels).plan(UPPER, LOWER);
  assert.ok(plan.found, "a route over the bridges and down the stairs");
  assert.equal(crossesLedge(grid, map.floor, plan.polyline), false);
  const onStairs = [...along(plan.polyline)].some(([x, y]) => x > STAIRS.x0 && x < STAIRS.x0 + 3 * STAIRS.tread && y >= STAIRS.y0 && y < STAIRS.y1);
  assert.ok(onStairs, "the route passes over the treads");
  for (const xy of along(plan.polyline)) assert.ok(isWalkable(levels, xy[0], xy[1]), `off the level grid at ${xy}`);

  const changes = levelChanges(plan.polyline, smoothedAt(smoothed), { trueHeightAt: (xy) => floorOfCell(grid, map.floor, xy) });
  assert.equal(changes.length, 1, JSON.stringify(changes));
  const [down] = changes;
  assert.equal(down.direction, "down");
  assert.equal(down.kind, "stairs");
  assert.ok(Math.abs(down.riseM + PLATFORM_M) < 0.1, `rise ${down.riseM}`);
  assert.ok(down.startM > 0.5 && down.endM < plan.length_m && down.startM < down.endM);
  assert.match(down.text, /^Go down the stairs \(0\.\d m\)$/);
});

test("made-up scene: a view route also takes the stairs", () => {
  const grid = sceneGrid();
  const map = levelMap(grid, trueFloorOfCells(grid, sceneSmoothed(), sceneTriangles()), new Float32Array(NX * NY).fill(Infinity), BODY_RADIUS_M);
  const planner = new ClearPlanner([levelGrid(grid, map), grid]);
  const goal = {
    target: { id: "box", centre: [LOWER[0] + 0.6, LOWER[1], 0.5] },
    accepts: (xy) => Math.hypot(xy[0] - LOWER[0], xy[1] - LOWER[1]) < 0.3,
    check: () => ({ ok: true, distanceM: 0.6, offsetRad: 0 }),
    finalView: () => ({ headingRad: 0, pitchRad: 0 }),
  };
  const plan = planner.planToView(UPPER, goal, 0);
  assert.ok(plan.found);
  assert.equal(planner.tierOfPlan(plan), 0);
  assert.equal(crossesLedge(grid, map.floor, plan.polyline), false);
});

test("level changes go into the step list in route order", () => {
  const steps = [
    { go_m: 3, turn: "left", turn_deg: 90, text: "Go 3.0 m, turn left" },
    { go_m: 4, turn: "arrive", turn_deg: 0, text: "Go 4.0 m, you have arrived" },
  ];
  const change = (startM, text) => ({ startM, endM: startM + 1, riseM: -0.8, direction: "down", kind: "stairs", from: [0, 0], to: [0, 0], text });
  assert.deepEqual(stepTexts(steps, [change(0.2, "Go down the stairs (0.8 m)"), change(5, "Go up the slope (0.4 m)")]), [
    "Go down the stairs (0.8 m)",
    "Go 3.0 m, turn left",
    "In 2.0 m, go up the slope (0.4 m)",
    "Go 4.0 m, you have arrived",
  ]);
  assert.deepEqual(stepTexts(steps), steps.map((s) => s.text));
  // A slow drift of the floor (0.2 m over 10 m) is not a level change.
  assert.deepEqual(levelChanges([[0, 0], [10, 0]], ([x]) => 0.02 * x), []);
});

// ── Auditorium ────────────────────────────────────────────────────────

const AUDITORIUM = new URL("../build/assets/auditorium/", import.meta.url).pathname;
const skip = !existsSync(`${AUDITORIUM}collider.glb`) && `no Auditorium scene at ${AUDITORIUM}`;

/** A point on the stage (0.9 m above the floor in front of it) and places on the floor and beyond. */
const STAGE = [-12.5, -3.0];
const PLACES = ["poi-00008", "poi-00076", "poi-00042", "poi-00137"]; // stage riser (floor in front), aisle, entrance/staircase, exit door

let auditorium = null;
async function loadAuditorium() {
  if (auditorium) return auditorium;
  const bundle = JSON.parse(readFileSync(`${AUDITORIUM}nav_bundle.json`, "utf8"));
  const meta = JSON.parse(readFileSync(`${AUDITORIUM}meta.json`, "utf8"));
  const kit = createNavKit(bundle, { viewerFromWorld: meta.viewer_from_world });
  const buf = readFileSync(`${AUDITORIUM}collider.glb`);
  const gltf = await new GLTFLoader().parseAsync(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), "");
  const matrix = viewerFromFloorOf(kit);
  const all = trianglesFromObject(gltf.scene, matrix);
  // The viewer's collider (src/rooms/layer.ts): local floors, the body's lower end a step above them.
  const heights = FloorHeights.ofKit(kit);
  const collider = makeCollider(all, { viewerFromFloor: matrix, floorAt: (x, z) => heights.viewerY(x, z), bodyBottomM: LOCAL_FLOOR_STEP_M });
  const survey = meshSurveyOfKit(kit, collider.triangles, all);
  console.log(`  auditorium survey: ${survey.ms.toFixed(0)} ms, ${survey.levels.bridgeCount} bridge cells, ${survey.levels.ledgeCount} ledge cells`);
  auditorium = { kit, survey, collider, planner: clearPlannerFor(kit, survey.clear, BODY_RADIUS_M, survey.levels) };
  return auditorium;
}

test("auditorium: from the stage, routes go down the stairs and never over a ledge", { skip }, async () => {
  const { kit, survey, planner } = await loadAuditorium();
  const map = survey.levels;
  const stageFloor = floorOfCell(kit.grid, map.floor, STAGE);
  assert.ok(stageFloor > -1.0 && stageFloor < -0.8, `the stage point stands on the stage (${stageFloor.toFixed(2)} m)`);
  assert.equal(planner.levels.safeTiers, 2);
  for (const tier of [0, 1]) assertNoLedgeBetweenNeighbours(planner["tiers"][tier].grid, map.floor);

  for (const id of PLACES) {
    const to = kit.get(id).standing_point.xy_m;
    const plan = planner.plan(STAGE, to);
    assert.ok(plan.found, `${id}: ${plan.message}`);
    assert.ok(planner.tierOfPlan(plan) < 2, `${id}: planned on a level-safe tier (${planner.tierOfPlan(plan)})`);
    assert.equal(plan.crossesDrop, false);
    assert.equal(crossesLedge(kit.grid, map.floor, plan.polyline), false, `${id}: crosses a ledge`);
    const grid = planner.gridOf(plan);
    for (const xy of along(plan.polyline)) assert.ok(isWalkable(grid, xy[0], xy[1]), `${id}: leaves the route grid at ${xy}`);

    // Down from the stage over stair-like cells: no jump over a step, and risers on the way.
    const heights = [...along(plan.polyline, 0.05)].map((xy) => floorOfCell(kit.grid, map.floor, xy)).filter((z) => !Number.isNaN(z));
    let worst = 0, risers = 0, reachedFloor = false;
    for (let k = 1; k < heights.length; k++) {
      const jump = Math.abs(heights[k] - heights[k - 1]);
      worst = Math.max(worst, jump);
      if (!reachedFloor && jump >= 0.06) risers++;
      if (heights[k] < -1.6) reachedFloor = true;
    }
    assert.ok(worst <= LEDGE_STEP_M, `${id}: a ${worst.toFixed(2)} m jump on the way`);
    assert.ok(reachedFloor && risers >= 3, `${id}: down to the floor over ${risers} risers`);
    const [first] = plan.levelChanges;
    assert.ok(first && first.direction === "down" && first.kind === "stairs" && first.riseM < -0.6, `${id}: ${JSON.stringify(plan.levelChanges)}`);
    console.log(`  stage -> ${kit.get(id).label} (${id}): ${plan.length_m.toFixed(1)} m; ${plan.levelChanges.map((c) => `${c.text} at ${c.startM.toFixed(1)}-${c.endM.toFixed(1)} m`).join("; ")}`);
  }
});

test("auditorium: without levels the stage has no route at all (spacegen leaves the stairs' top out)", { skip }, async () => {
  const { kit, survey } = await loadAuditorium();
  const old = clearPlannerFor(kit, survey.clear);
  for (const id of PLACES) assert.equal(old.plan(STAGE, kit.get(id).standing_point.xy_m).found, false, id);
});

test("auditorium: a route re-planned from the stairs stays level-safe", { skip }, async () => {
  const { kit, survey, planner } = await loadAuditorium();
  const to = kit.get("poi-00076").standing_point.xy_m;
  const full = planner.plan(STAGE, to);
  assert.ok(full.found);
  // Re-plan from points along the route, as the director does while the visitor walks on their own.
  const points = [...along(full.polyline, 0.5)];
  for (const from of points.slice(1, -1)) {
    const plan = planner.plan(from, to);
    assert.ok(plan.found && planner.tierOfPlan(plan) < 2, `from ${from}`);
    assert.equal(crossesLedge(kit.grid, survey.levels.floor, plan.polyline), false, `from ${from}`);
  }
});

// ── A scene with one floor plane ───────────────────────────────────────

test("New Home (no local floors): no level tiers, the same clearance and the same routes as before", async () => {
  const dir = new URL("../build/assets/house/", import.meta.url).pathname;
  const bundle = JSON.parse(readFileSync(`${dir}nav_bundle.json`, "utf8"));
  const meta = JSON.parse(readFileSync(`${dir}meta.json`, "utf8"));
  const kit = createNavKit(bundle, { viewerFromWorld: meta.viewer_from_world });
  assert.equal(FloorHeights.ofKit(kit), null);
  const buf = readFileSync(`${dir}collider.glb`);
  const gltf = await new GLTFLoader().parseAsync(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), "");
  const matrix = viewerFromFloorOf(kit);
  const all = trianglesFromObject(gltf.scene, matrix);
  const collider = makeCollider(all, { viewerFromFloor: matrix });
  const survey = meshSurveyOfKit(kit, collider.triangles, all);
  assert.equal(survey.levels, null);
  assert.deepEqual(survey.clear, meshClearanceOfKit(kit, collider.triangles));
  const planner = clearPlannerFor(kit, survey.clear, BODY_RADIUS_M, survey.levels);
  assert.equal(planner.tierCount, 2);
  assert.equal(planner.levels, null);
  const rooms = kit.rooms.filter((room) => room.standing_point);
  const plan = planner.plan(rooms[0].standing_point.xy_m, rooms[1].standing_point.xy_m);
  assert.ok(plan.found);
  assert.equal(plan.levelChanges, undefined);
  assert.equal(plan.crossesDrop, undefined);
});
