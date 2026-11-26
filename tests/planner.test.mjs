// The web planner against spacegen's Python planner, on the real grids of three captures.
//
//   node --test tests/planner.test.mjs
//
// tests/fixtures/<scene>.nav_bundle.json are the viewer bundles of the Round 2 runs;
// <scene>.routes.json hold what spacegen.navmap.route returned for seeded random pairs
// (tools/planner_reference.py). No mocks: the grid, the planner and the walk are the real ones.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { isWalkable, makeGrid } from "../src/nav/kit/navkit.js";
import { RoutePlanner, formatDuration } from "../src/nav/planner.ts";

const SCENES = ["new-home-r2", "vyas-room-r2", "m-block-v4"];
const LENGTH_TOLERANCE = 0.05;

const load = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));

/** Points along a floor polyline every quarter cell. */
function* along(grid, polyline) {
  const step = grid.cell / 4;
  for (let i = 1; i < polyline.length; i++) {
    const [ax, ay] = polyline[i - 1];
    const [bx, by] = polyline[i];
    const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / step));
    for (let k = 0; k <= n; k++) yield [ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n];
  }
}

for (const scene of SCENES) {
  const grid = makeGrid(load(`${scene}.nav_bundle.json`).grid);
  const reference = load(`${scene}.routes.json`).queries;

  for (const marginM of [0, 0.05]) {
    // The grid's own cells are the Python planner's: lengths must agree within 5%. An extra margin
    // closes narrow passages and may detour, so it only has to stay reachable and near.
    const tolerance = marginM === 0 ? LENGTH_TOLERANCE : 0.25;
    test(`${scene}: margin ${marginM} m keeps the Python planner's reachability, length within ${tolerance * 100}%`, () => {
      const planner = new RoutePlanner(grid, { marginM });
      let found = 0;
      let reduced = 0;
      let worst = 0;

      for (const query of reference) {
        const plan = planner.plan(query.from, query.to);
        assert.equal(plan.found, query.found, `reachability differs for ${JSON.stringify(query)}`);
        if (!plan.found) {
          assert.ok(plan.message.length > 20, "an unreachable query must come with a message");
          continue;
        }

        found += 1;
        reduced += plan.reducedMargin ? 1 : 0;
        const relative = query.length_m === 0 ? Math.abs(plan.length_m) : Math.abs(plan.length_m - query.length_m) / query.length_m;
        worst = Math.max(worst, relative);
        assert.ok(relative <= tolerance, `length ${plan.length_m.toFixed(3)} vs Python ${query.length_m} (${(relative * 100).toFixed(1)}%)`);
      }

      console.log(`  ${scene} margin ${marginM}: ${reference.length} queries, ${found} reachable, worst length difference ${(worst * 100).toFixed(2)}%, ${reduced} used the fallback margin`);
    });
  }

  test(`${scene}: routes and walks never cross a blocked cell`, () => {
    const planner = new RoutePlanner(grid);

    for (const query of reference.filter((q) => q.found)) {
      const plan = planner.plan(query.from, query.to);
      assert.ok(plan.found);

      for (const point of along(grid, plan.polyline)) assert.ok(isWalkable(grid, point[0], point[1]), `smoothed route crosses a blocked cell at ${point}`);
      if (!plan.reducedMargin) for (const point of along(planner.roomyGrid, plan.polyline)) assert.ok(isWalkable(planner.roomyGrid, point[0], point[1]), `route leaves the margin at ${point}`);

      const walk = planner.walk(plan);
      for (const point of along(grid, walk.path)) assert.ok(isWalkable(grid, point[0], point[1]), `walk path crosses a blocked cell at ${point}`);
      for (let t = 0; t <= walk.duration_s; t += 0.1) {
        const { xy } = walk.at(t);
        assert.ok(isWalkable(grid, xy[0], xy[1]), `walker at t=${t.toFixed(1)} s stands on a blocked cell`);
      }
    }
  });

  test(`${scene}: geometry of a route (length, duration, ends)`, () => {
    const planner = new RoutePlanner(grid);
    const query = reference.find((q) => q.found && q.length_m > 1);
    assert.ok(query, "no reachable query longer than 1 m");

    const plan = planner.plan(query.from, query.to);
    assert.ok(plan.found);

    let sum = 0;
    for (let i = 1; i < plan.polyline.length; i++) sum += Math.hypot(plan.polyline[i][0] - plan.polyline[i - 1][0], plan.polyline[i][1] - plan.polyline[i - 1][1]);
    assert.ok(Math.abs(sum - plan.length_m) < 1e-9);
    assert.ok(Math.abs(plan.duration_s - plan.length_m / 1.2) < 1e-9);

    const [ex, ey] = plan.polyline.at(-1);
    assert.ok(Math.hypot(ex - query.to[0], ey - query.to[1]) <= grid.params.snap_limit + grid.cell);

    const walk = planner.walk(plan);
    assert.ok(Math.abs(walk.length_m - plan.length_m) <= plan.length_m * 0.05, "corner rounding should change the length little");
    assert.ok(walk.at(walk.duration_s).done);
  });
}

test("a destination off the floor gives a message, not a route", () => {
  const grid = makeGrid(load("vyas-room-r2.nav_bundle.json").grid);
  const start = load("vyas-room-r2.routes.json").queries.find((q) => q.found).from;
  const plan = new RoutePlanner(grid).plan(start, [1000, 1000]);
  assert.equal(plan.found, false);
  assert.match(plan.message, /not on walkable floor/);
});

test("walk time text", () => {
  assert.equal(formatDuration(0.2), "1 s");
  assert.equal(formatDuration(42.4), "42 s");
  assert.equal(formatDuration(65), "1 min 05 s");
});
