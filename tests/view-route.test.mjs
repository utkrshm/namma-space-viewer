// A route to a POI ends where the POI is in view: the New Home table to the cabinet in the kitchen,
// on the real navigation grid and the real scene mesh (mesh_web.glb, floor frame).
//
//   node --test tests/view-route.test.mjs
//
// Reads build/assets/new-home-pois2/ (nav_bundle.json and mesh_web.glb). Not in the repository:
// the build folder is generated, so the test is skipped with a note when the folder is missing.
// The sight check at the stop is repeated here by brute force over every triangle (no index), so
// the index in src/nav/sight.ts is checked against the plain ray test.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { makeGrid, isWalkable } from "../src/nav/kit/navkit.js";
import { parseGlbTriangles, SightIndex } from "../src/nav/sight.ts";
import { RoutePlanner } from "../src/nav/planner.ts";
import { ViewGoal, VIEW_RULES } from "../src/nav/view-goal.ts";

const DIR = new URL("../build/assets/new-home-pois2/", import.meta.url);
const HAVE_DATA = existsSync(new URL("nav_bundle.json", DIR)) && existsSync(new URL("mesh_web.glb", DIR));
const skip = HAVE_DATA ? false : "build/assets/new-home-pois2 is not built here (nav_bundle.json and mesh_web.glb)";

const deg = (rad) => (rad * 180) / Math.PI;

/** Point inside an oriented box (centre, size, yaw), grown by `margin`. */
function inBox(p, box, margin) {
  const dx = p[0] - box.centre[0], dy = p[1] - box.centre[1], dz = p[2] - box.centre[2];
  const c = Math.cos(box.yawRad), s = Math.sin(box.yawRad);
  const along = dx * c + dy * s, across = -dx * s + dy * c;
  return Math.abs(along) <= box.size[0] / 2 + margin && Math.abs(across) <= box.size[1] / 2 + margin && Math.abs(dz) <= box.size[2] / 2 + margin;
}

/** Brute force: the first triangle, not on the target, that the segment a -> b crosses (t in (0, 1)). */
function bruteBlocker(mesh, a, b, box) {
  const P = mesh.positions, I = mesh.indices;
  const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const length = Math.hypot(...d);
  let best = null;
  for (let t = 0; t < I.length / 3; t++) {
    const v = [I[3 * t], I[3 * t + 1], I[3 * t + 2]].map((k) => [P[3 * k], P[3 * k + 1], P[3 * k + 2]]);
    const centroid = [0, 1, 2].map((c) => (v[0][c] + v[1][c] + v[2][c]) / 3);
    if (inBox(centroid, box, 0.05)) continue;
    const e1 = [0, 1, 2].map((c) => v[1][c] - v[0][c]), e2 = [0, 1, 2].map((c) => v[2][c] - v[0][c]);
    const h = [d[1] * e2[2] - d[2] * e2[1], d[2] * e2[0] - d[0] * e2[2], d[0] * e2[1] - d[1] * e2[0]];
    const det = e1[0] * h[0] + e1[1] * h[1] + e1[2] * h[2];
    if (Math.abs(det) < 1e-12) continue;
    const s = [0, 1, 2].map((c) => a[c] - v[0][c]);
    const u = (s[0] * h[0] + s[1] * h[1] + s[2] * h[2]) / det;
    if (u < 0 || u > 1) continue;
    const q = [s[1] * e1[2] - s[2] * e1[1], s[2] * e1[0] - s[0] * e1[2], s[0] * e1[1] - s[1] * e1[0]];
    const w = (d[0] * q[0] + d[1] * q[1] + d[2] * q[2]) / det;
    if (w < 0 || u + w > 1) continue;
    const tt = (e2[0] * q[0] + e2[1] * q[1] + e2[2] * q[2]) / det;
    if (tt <= 0 || tt >= 1) continue;
    const dist = tt * length;
    if (dist < 0.05 || length - dist < 0.05) continue;
    if (!best || dist < best.distanceM) best = { distanceM: dist, triangle: t };
  }
  return best;
}

/** Walking heading of a polyline at its end: from the point 0.5 m back (the rule the goal test uses). */
function approachOf(polyline) {
  const [sx, sy] = polyline[polyline.length - 1];
  for (let i = polyline.length - 2; i >= 0; i--) {
    const [x, y] = polyline[i];
    if (Math.hypot(sx - x, sy - y) >= 0.5) return Math.atan2(sy - y, sx - x);
  }
  return null;
}

const turnsOf = (plan) => plan.steps.filter((s) => s.turn !== "arrive").length;

test("New Home: table in the living room to the cabinet in the kitchen ends in view of the cabinet", { skip }, async (t) => {
  const bundle = JSON.parse(readFileSync(new URL("nav_bundle.json", DIR), "utf8"));
  const grid = makeGrid(bundle.grid);
  const glb = readFileSync(new URL("mesh_web.glb", DIR));
  const mesh = parseGlbTriangles(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength));
  const sight = new SightIndex(mesh);
  const poi = (id) => bundle.pois.find((p) => p.id === id);
  const table = poi("table-x-9y+5");
  const cabinet = poi("cabinet-x+4y-3");
  assert.ok(table && cabinet, "the table and the cabinet are in the bundle");

  const box = (p) => ({ centre: p.box.centre_m, size: p.box.size_m, yawRad: p.box.yaw_rad });
  const target = { id: cabinet.id, centre: cabinet.centre_m, box: box(cabinet) };
  const goal = new ViewGoal(sight, target);
  const planner = new RoutePlanner(grid);
  const start = table.standing_point.xy_m;

  // The start is on the table's walkable side: walkable floor, outside the table's box.
  assert.ok(isWalkable(grid, start[0], start[1]), "start is on walkable floor");
  assert.equal(inBox([start[0], start[1], 0.5], box(table), 0), false, "start is not inside the table");

  // The old route ended at the cabinet's standing point: it does not see the cabinet.
  const old = planner.plan(start, cabinet.standing_point.xy_m);
  assert.ok(old.found);
  const oldStop = old.polyline.at(-1);
  const oldCheck = goal.check(oldStop, approachOf(old.polyline));
  assert.equal(oldCheck.ok, false, "the old end is not a view of the cabinet");

  // The new route: stops at the first walkable point that meets the goal.
  const plan = planner.planToView(start, goal, null);
  assert.ok(plan.found, plan.found ? "" : plan.message);
  const stop = plan.view.stop;
  const approach = approachOf(plan.polyline);
  const check = goal.check(stop, approach);
  assert.equal(check.ok, true, `failed: ${check.failed.join(",")}`);
  assert.ok(isWalkable(grid, stop[0], stop[1]), "the stop is on walkable floor");

  // (a) distance, (c) the 60 degree view, (b) sight, checked again by brute force over every triangle.
  assert.ok(check.distanceM >= VIEW_RULES.minDistanceM && check.distanceM <= VIEW_RULES.maxDistanceM);
  assert.ok(check.offsetRad <= VIEW_RULES.halfFovRad);
  const camera = [stop[0], stop[1], VIEW_RULES.cameraHeightM];
  assert.equal(bruteBlocker(mesh, camera, cabinet.centre_m, box(cabinet)), null, "no triangle between the camera and the cabinet");

  // (d) the final turn faces the cabinet centre from the stop.
  const finalTurn = plan.view.finalHeadingRad;
  const bearing = Math.atan2(cabinet.centre_m[1] - stop[1], cabinet.centre_m[0] - stop[0]);
  assert.ok(Math.abs(finalTurn - bearing) < 1e-9, "the final heading faces the cabinet");

  // The path is no longer than a viewing route should need: within 25% of the old shortest path.
  assert.ok(plan.length_m <= old.length_m * 1.25, `length ${plan.length_m} vs old ${old.length_m}`);

  // The walk stops at the first walkable point that meets the goal: no earlier point of the path does.
  const dense = [];
  for (let i = 1; i < plan.polyline.length; i++) {
    const [ax, ay] = plan.polyline[i - 1], [bx, by] = plan.polyline[i];
    const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 0.1));
    for (let k = 0; k < n; k++) dense.push([ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n]);
  }
  let earlier = 0;
  for (let i = 0; i < dense.length; i++) {
    if (Math.hypot(dense[i][0] - stop[0], dense[i][1] - stop[1]) < 0.15) break;
    const prefix = dense.slice(0, i + 1);
    const a = approachOf(prefix);
    if (a !== null && goal.accepts(dense[i], a)) earlier += 1;
  }
  assert.equal(earlier, 0, "no earlier point of the route already meets the goal");

  const clearance = goal.clearanceFrom(stop);
  const walk = planner.walk(plan, { startHeading: 0 });
  const end = walk.at(walk.duration_s);
  t.diagnostic(`table ${table.id} at ${start.map((v) => v.toFixed(3))} -> cabinet ${cabinet.id}`);
  t.diagnostic(`old shortest to standing point: length ${old.length_m.toFixed(2)} m, turns ${turnsOf(old)}, stop ${oldStop.map((v) => v.toFixed(2))}, view check ok=${oldCheck.ok} failed=${oldCheck.failed.join(",")} distance ${oldCheck.distanceM.toFixed(2)} m offset ${deg(oldCheck.offsetRad).toFixed(1)} deg`);
  t.diagnostic(`new view route: length ${plan.length_m.toFixed(2)} m, turns ${turnsOf(plan)}, stop ${stop.map((v) => v.toFixed(3))}, distance ${check.distanceM.toFixed(2)} m, offset ${deg(check.offsetRad).toFixed(1)} deg, final turn ${deg(Math.abs(finalTurn - approach)).toFixed(1)} deg, sight clear, clearance ${clearance.toFixed(3)} m`);
  t.diagnostic(`walk ends at ${end.xy.map((v) => v.toFixed(3))} after ${walk.duration_s.toFixed(1)} s`);
});
