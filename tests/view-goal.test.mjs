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
import { RELAXED, ViewGoal, VIEW_RULES } from "../src/nav/view-goal.ts";

// The checks of the centre distance, sight and field of view, without the room and front-face rules
// (those are tested below and in tests/view-face.test.mjs on the real scene).
const CENTRE_RULE = { ...VIEW_RULES, frontFace: false, sameRoom: false };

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
  const goal = new ViewGoal(sight, POI, CENTRE_RULE);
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
  const goal = new ViewGoal(sight, POI, CENTRE_RULE);
  const check = goal.check(STAND, FACING_POI);
  assert.equal(check.ok, false);
  assert.deepEqual(check.failed, ["sight"]);
  assert.equal(goal.accepts(STAND, FACING_POI), false);
});

test("a wall beside the sight line does not block it: the test is a ray test, not a bounding guess", () => {
  // The wall covers y in [0.5, 2]; the sight line runs along y = 0 and passes by its edge.
  const sight = new SightIndex(mesh((v, i) => wall(v, i, 1, 0.5, 2)));
  const goal = new ViewGoal(sight, POI, CENTRE_RULE);
  assert.equal(goal.accepts(STAND, FACING_POI), true);
});

test("the POI's own surfaces do not block the view, a wall just in front of the POI does", () => {
  // A face of the POI box at x = 1.85 lies in the POI's own body (the box grown by 5 cm): not a blocker.
  const own = new SightIndex(mesh((v, i) => quad(v, i, [1.85, -0.2, 0], [1.85, 0.2, 0], [1.85, 0.2, 0.8], [1.85, -0.2, 0.8])));
  assert.equal(new ViewGoal(own, POI, CENTRE_RULE).accepts(STAND, FACING_POI), true);

  // The same face 0.5 m in front of the box is another object: it blocks.
  const other = new SightIndex(mesh((v, i) => wall(v, i, 1.45, -2, 2)));
  assert.equal(new ViewGoal(other, POI, CENTRE_RULE).accepts(STAND, FACING_POI), false);
});

test("distance: closer than 1.0 m or farther than 3.0 m is refused", () => {
  const sight = new SightIndex(mesh(() => {}));
  // A POI at eye height, so the 3D distance is the horizontal one: 0.5 m is too close.
  const eyeHeight = new ViewGoal(sight, { id: "eye", centre: [2, 0, 1.5], box: null }, CENTRE_RULE);
  const close = eyeHeight.check([1.5, 0], FACING_POI);
  assert.ok(close.failed.includes("distance"), "0.5 m is too close");
  assert.ok(close.distanceM < VIEW_RULES.minDistanceM);
  const goal = new ViewGoal(sight, POI, CENTRE_RULE);
  const far = goal.check([-1.5, 0], FACING_POI);
  assert.ok(far.failed.includes("distance"), "over 3.0 m is too far");
  assert.ok(far.distanceM > VIEW_RULES.maxDistanceM);
});

test("field of view: the POI beyond 30 degrees off the walking heading is refused, inside it is accepted", () => {
  const sight = new SightIndex(mesh(() => {}));
  const goal = new ViewGoal(sight, POI, CENTRE_RULE);
  const beside = goal.check(STAND, Math.PI / 2); // walking north, the POI is due east: 90 degrees off
  assert.deepEqual(beside.failed, ["fov"]);
  const edge = goal.check(STAND, -(25 * Math.PI) / 180); // 25 degrees off: inside the 60 degree view
  assert.equal(edge.ok, true);
});

test("the final view faces the POI from the stop: heading to the centre, pitch down to its height, at most 25 deg down", () => {
  const sight = new SightIndex(mesh(() => {}));
  const goal = new ViewGoal(sight, POI, CENTRE_RULE);
  const view = goal.finalView([0, 0]);
  assert.ok(Math.abs(view.headingRad) < 1e-12);
  // atan2(0.4 - 1.5, 2) is 28.8 deg down: capped at 25 deg.
  assert.ok(Math.abs(view.pitchRad + VIEW_RULES.maxDownPitchRad) < 1e-12);
  const far = goal.finalView([-2, 0]); // 4 m away: 15.4 deg down, not capped
  assert.ok(Math.abs(far.pitchRad - Math.atan2(0.4 - 1.5, 4)) < 1e-12);
});

// A slab 2 m long and 0.2 m deep (like a cabinet front), centred at (0, 0), long side along x, in a
// room that is only on its south side (y < 0), with a wall just north of it.
const SLAB = { id: "slab", centre: [0, 0, 0.4], box: { centre: [0, 0, 0.4], size: [2, 0.2, 0.8], yawRad: 0 }, room: [[-3, -3], [3, -3], [3, 0.3], [-3, 0.3]] };

test("front face: the long face that opens into the room is chosen; the stop is 1-2 m in front of it, within 30 deg", () => {
  const sight = new SightIndex(mesh((v, i) => quad(v, i, [-3, 0.5, 0], [3, 0.5, 0], [3, 0.5, 3], [-3, 0.5, 3])));
  const walkable = (xy) => xy[1] < 0.4; // nothing behind the wall
  const goal = new ViewGoal(sight, SLAB, VIEW_RULES, walkable);
  assert.deepEqual(goal.front.normal.map((v) => Math.round(v)), [0, -1], "the face towards -y");
  const facing = Math.PI / 2; // walking north, towards the slab
  assert.equal(goal.check([0, -1.6], facing).ok, true, "1.5 m in front, straight on");
  assert.deepEqual(goal.check([0, -0.6], facing).failed, ["front"], "0.5 m from the face: too close");
  assert.deepEqual(goal.check([0, -2.6], facing).failed, ["front"], "2.5 m from the face: too far");
  assert.ok(goal.check([1.5, -1.0], Math.PI * 0.75).failed.includes("front"), "56 deg off the normal");
  assert.ok(goal.check([0, 1.6], -facing).failed.includes("front"), "behind the slab");
  assert.ok(goal.check([0, 1.6], -facing).failed.includes("room"), "and outside its room");
});

test("relaxed levels: each gives up the rules it says, in order, the last is the centre rule", () => {
  assert.equal(RELAXED[0].relaxed, "none");
  assert.equal(RELAXED[0].rules, VIEW_RULES);
  assert.equal(RELAXED[1].rules.approachFov, false);
  assert.equal(RELAXED[2].rules.faceHalfAngleRad > VIEW_RULES.faceHalfAngleRad, true);
  assert.equal(RELAXED[3].rules.faceMinM < RELAXED[2].rules.faceMinM, true);
  assert.equal(RELAXED[4].rules.frontFace, false);
  assert.equal(RELAXED[4].rules.sameRoom, true);
  assert.equal(RELAXED[5].rules.sameRoom, false);
  assert.equal(RELAXED.at(-1).rules.frontFace, false);
});

test("clearance counts only the open part of the sight line, before the POI", () => {
  // A wall 0.5 m off the sight line, on the camera's side of the POI: the line runs 0.5 m from it.
  const sight = new SightIndex(mesh((v, i) => wall(v, i, 1, 0.5, 2)));
  const goal = new ViewGoal(sight, POI, CENTRE_RULE);
  const clearance = goal.clearanceFrom(STAND);
  assert.ok(clearance > 0.45 && clearance < 0.55, `clearance ${clearance}`);
});
