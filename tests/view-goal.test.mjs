// The view goal (src/nav/view-goal.ts) and the sight-line ray test (src/nav/sight.ts) on small
// synthetic meshes: a wall that blocks the view, an open view, and the POI's own surfaces.
//
//   node --test tests/view-goal.test.mjs
//
// The meshes here are geometry written out by hand to test the rules; the real-data checks are
// in tests/view-route.test.mjs.

import assert from "node:assert/strict";
import { test } from "node:test";
import { SightIndex } from "../src/nav/sight.ts";
import { ViewGoal, VIEW_RULES } from "../src/nav/view-goal.ts";

/** Quad (two triangles) with corners p0..p3 in order, as triangle indices into `vertices`. */
function quad(vertices, indices, p0, p1, p2, p3) {
  const base = vertices.length / 3;
  for (const p of [p0, p1, p2, p3]) vertices.push(...p);
  indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
}

/** A vertical wall at x = `x`, spanning y in [y0, y1] and z in [0, 3]. */
function wall(vertices, indices, x, y0, y1) {
  quad(vertices, indices, [x, y0, 0], [x, y1, 0], [x, y1, 3], [x, y0, 3]);
}

/** Mesh object as parseGlbTriangles returns it. */
function mesh(build) {
  const vertices = [];
  const indices = [];
  build(vertices, indices);
  return { positions: Float32Array.from(vertices), indices: Uint32Array.from(indices) };
}

// A POI (a box 0.4 m square, 0.8 m tall, centred at (2, 0, 0.4)) with the camera 2.2 m to its west.
const POI = { id: "test-poi", centre: [2, 0, 0.4], box: { centre: [2, 0, 0.4], size: [0.4, 0.4, 0.8], yawRad: 0 } };
const STAND = [0, 0];
const FACING_POI = 0; // heading +x, towards the POI

test("open view: the goal accepts a standing point 2.2 m from the POI, facing it, with nothing between", () => {
  const sight = new SightIndex(mesh(() => {}));
  const goal = new ViewGoal(sight, POI);
  const check = goal.check(STAND, FACING_POI);
  assert.equal(check.ok, true, `failed: ${check.failed.join(",")}`);
  assert.equal(check.sightClear, true);
  assert.ok(Math.abs(check.distanceM - Math.hypot(2, 0, 1.5 - 0.4)) < 1e-9);
  assert.equal(goal.accepts(STAND, FACING_POI), true);
});

test("a wall between the camera and the POI blocks the view: the predicate returns false", () => {
  const sight = new SightIndex(
    mesh((v, i) => wall(v, i, 1, -2, 2)),
  );
  const goal = new ViewGoal(sight, POI);
  const check = goal.check(STAND, FACING_POI);
  assert.equal(check.ok, false);
  assert.deepEqual(check.failed, ["sight"]);
  assert.equal(goal.accepts(STAND, FACING_POI), false);
});

test("a wall beside the sight line does not block it: the test is a ray test, not a bounding guess", () => {
  // The wall covers y in [0.5, 2]; the sight line runs along y = 0 and passes by its edge.
  const sight = new SightIndex(mesh((v, i) => wall(v, i, 1, 0.5, 2)));
  const goal = new ViewGoal(sight, POI);
  assert.equal(goal.accepts(STAND, FACING_POI), true);
});

test("the POI's own surfaces do not block the view, a wall just in front of the POI does", () => {
  // A face of the POI box at x = 1.85 lies in the POI's own body (the box grown by 5 cm): not a blocker.
  const own = new SightIndex(mesh((v, i) => quad(v, i, [1.85, -0.2, 0], [1.85, 0.2, 0], [1.85, 0.2, 0.8], [1.85, -0.2, 0.8])));
  assert.equal(new ViewGoal(own, POI).accepts(STAND, FACING_POI), true);

  // The same face 0.5 m in front of the box is another object: it blocks.
  const other = new SightIndex(mesh((v, i) => wall(v, i, 1.45, -2, 2)));
  assert.equal(new ViewGoal(other, POI).accepts(STAND, FACING_POI), false);
});

test("distance: closer than 1.0 m or farther than 3.0 m is refused", () => {
  const sight = new SightIndex(mesh(() => {}));
  // A POI at eye height, so the 3D distance is the horizontal one: 0.5 m is too close.
  const eyeHeight = new ViewGoal(sight, { id: "eye", centre: [2, 0, 1.5], box: null });
  const close = eyeHeight.check([1.5, 0], FACING_POI);
  assert.ok(close.failed.includes("distance"), "0.5 m is too close");
  assert.ok(close.distanceM < VIEW_RULES.minDistanceM);
  const goal = new ViewGoal(sight, POI);
  const far = goal.check([-1.5, 0], FACING_POI);
  assert.ok(far.failed.includes("distance"), "over 3.0 m is too far");
  assert.ok(far.distanceM > VIEW_RULES.maxDistanceM);
});

test("field of view: the POI beyond 30 degrees off the walking heading is refused, inside it is accepted", () => {
  const sight = new SightIndex(mesh(() => {}));
  const goal = new ViewGoal(sight, POI);
  const beside = goal.check(STAND, Math.PI / 2); // walking north, the POI is due east: 90 degrees off
  assert.deepEqual(beside.failed, ["fov"]);
  const edge = goal.check(STAND, -(25 * Math.PI) / 180); // 25 degrees off: inside the 60 degree view
  assert.equal(edge.ok, true);
});

test("the final view faces the POI from the stop: heading to the centre, pitch down to its height", () => {
  const sight = new SightIndex(mesh(() => {}));
  const goal = new ViewGoal(sight, POI);
  const view = goal.finalView([0, 0]);
  assert.ok(Math.abs(view.headingRad) < 1e-12);
  assert.ok(Math.abs(view.pitchRad - Math.atan2(0.4 - 1.5, 2)) < 1e-12);
});

test("clearance counts only the open part of the sight line, before the POI", () => {
  // A wall 0.5 m off the sight line, on the camera's side of the POI: the line runs 0.5 m from it.
  const sight = new SightIndex(mesh((v, i) => wall(v, i, 1, 0.5, 2)));
  const goal = new ViewGoal(sight, POI);
  const clearance = goal.clearanceFrom(STAND);
  assert.ok(clearance > 0.45 && clearance < 0.55, `clearance ${clearance}`);
});
