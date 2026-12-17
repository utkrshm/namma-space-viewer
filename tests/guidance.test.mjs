// Directions mode's words and arrow (src/nav/guidance.ts): the instruction from a route polyline,
// the visitor's spot and heading and an optional list of level changes; the look-ahead point the
// arrow points at; the relative angle; distance formatting.
//
//   npm run test:guidance
//
// Floor frame: x east, y north, headings counter-clockwise from +x, positive angles to the left.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatDistance,
  guide,
  instructionText,
  locateOnPolyline,
  lookAheadPoint,
  pointAlong,
  relativeAngle,
} from "../src/nav/guidance.ts";

const EAST = 0;
const WEST = Math.PI;
const deg = (rad) => (rad * 180) / Math.PI;
const near = (a, b, tolerance = 1e-6) => Math.abs(a - b) <= tolerance;

test("a left turn ahead is announced with its distance, then said as due now", () => {
  const route = [[0, 0], [5, 0], [5, 5]];
  const far = guide(route, [0, 0], EAST);
  assert.equal(far.kind, "left");
  assert.equal(instructionText(far), "Turn left in 5 m");
  assert.ok(near(far.remainingM, 10));
  assert.ok(near(far.arrowRad, 0), "the arrow points straight ahead along the first leg");

  const close = guide(route, [4, 0], EAST);
  assert.equal(instructionText(close), "Turn left");
  assert.equal(close.inM, null);
});

test("a right turn ahead", () => {
  const g = guide([[0, 0], [5, 0], [5, -5]], [1, 0], EAST);
  assert.equal(g.kind, "right");
  assert.equal(instructionText(g), "Turn right in 4 m");
});

test("facing away from the route: turn around, or turn left / right to face it", () => {
  const route = [[0, 0], [10, 0]];
  const behind = guide(route, [0, 0], WEST);
  assert.equal(behind.kind, "around");
  assert.equal(instructionText(behind), "Turn around");
  assert.ok(near(Math.abs(behind.arrowRad), Math.PI));

  // Facing south, the route is to the left (east is 90 degrees counter-clockwise from south).
  const side = guide(route, [0, 0], -Math.PI / 2);
  assert.equal(side.kind, "left");
  assert.equal(instructionText(side), "Turn left");
  assert.ok(near(deg(side.arrowRad), 90));
});

test("straight on: no corner within reach, then the last leg", () => {
  assert.equal(instructionText(guide([[0, 0], [20, 0], [20, 5]], [0, 0], EAST)), "Go straight");
  assert.equal(instructionText(guide([[0, 0], [30, 0]], [0, 0], EAST)), "Go straight");
  assert.equal(instructionText(guide([[0, 0], [8, 0]], [0, 0], EAST)), "Arrive in 8 m");
  assert.equal(instructionText(guide([[0, 0], [8, 0]], [7, 0], EAST)), "Almost there");
});

test("the arrow follows the route around a wall, not the straight line through it", () => {
  // The destination (4, 0) is due east, but the route goes north, east, then south around a wall.
  const route = [[0, 0], [0, 3], [4, 3], [4, 0]];
  const g = guide(route, [0, 0], EAST);
  assert.ok(near(deg(g.arrowRad), 90), `arrow ${deg(g.arrowRad)} should point north (left)`);
  assert.deepEqual(g.target, [0, 1.75]);
});

test("look-ahead: the next corner when nearer, past a corner that is too close", () => {
  const route = [[0, 0], [5, 0], [5, 5]];
  assert.deepEqual(lookAheadPoint(route, 0), [1.75, 0]);
  // 1 m before the corner: the corner itself.
  assert.deepEqual(lookAheadPoint(route, 4), [5, 0]);
  // 0.2 m before it (less than MIN_AHEAD_M): 1.75 m on, round the corner on the next leg.
  const past = lookAheadPoint(route, 4.8);
  assert.ok(near(past[0], 5) && near(past[1], 1.55), `got ${past}`);
  // The visitor is told to face the next leg, and the arrow points diagonally left.
  const g = guide(route, [4.8, 0], EAST);
  assert.ok(deg(g.arrowRad) > 60 && deg(g.arrowRad) < 90);
  assert.equal(g.kind, "left");
  // Near the end the arrow points at the end.
  assert.deepEqual(lookAheadPoint(route, 9.5), [5, 5]);
});

test("where the visitor stands along the route", () => {
  const route = [[0, 0], [5, 0], [5, 5]];
  const at = locateOnPolyline(route, [2, 0.5]);
  assert.ok(near(at.alongM, 2) && near(at.offM, 0.5));
  const later = locateOnPolyline(route, [5.2, 3]);
  assert.ok(near(later.alongM, 8) && near(later.offM, 0.2));
  // Between replans the remaining distance falls as the visitor walks on.
  assert.ok(guide(route, [3, 0], EAST).remainingM < guide(route, [2, 0], EAST).remainingM);
  assert.deepEqual(pointAlong(route, 7), [5, 2]);
});

test("relative angle: positive to the left, wrapped", () => {
  assert.ok(near(relativeAngle([0, 0], [0, 1], EAST), Math.PI / 2));
  assert.ok(near(relativeAngle([0, 0], [0, -1], EAST), -Math.PI / 2));
  assert.ok(near(relativeAngle([0, 0], [1, -0.001], (350 * Math.PI) / 180), (10 * Math.PI) / 180, 1e-3));
  assert.equal(relativeAngle([1, 1], [1, 1], EAST), 0);
});

test("level changes come first when they come before the next corner", () => {
  const route = [[0, 0], [10, 0], [10, 5]];
  const stairs = [{ startM: 6, endM: 9, riseM: -1.5, direction: "down", kind: "stairs" }];
  const ahead = guide(route, [0, 0], EAST, stairs);
  assert.equal(ahead.kind, "down");
  assert.equal(instructionText(ahead), "Take the stairs down in 6 m");
  assert.equal(ahead.action, "Take the stairs down", "the spoken action has no distance");

  assert.equal(instructionText(guide(route, [5, 0], EAST, stairs)), "Take the stairs down");
  assert.equal(instructionText(guide(route, [7, 0], EAST, stairs)), "Keep going down");
  // Past the stairs the corner is next again.
  assert.equal(instructionText(guide(route, [9.5, 0], EAST, stairs)), "Turn left");

  // Stairs after the corner: the corner first.
  const later = [{ startM: 12, endM: 14, riseM: 1.2, direction: "up", kind: "stairs" }];
  assert.equal(instructionText(guide(route, [0, 0], EAST, later)), "Turn left in 10 m");
  assert.equal(instructionText(guide(route, [10, 1], Math.PI / 2, later)), "Take the stairs up");
  // A slope says so; a level change without a kind is taken as stairs.
  assert.equal(instructionText(guide(route, [0, 0], EAST, [{ startM: 4, endM: 7, riseM: -0.6, direction: "down", kind: "slope" }])), "Go down the slope in 4 m");
  assert.equal(instructionText(guide(route, [0, 0], EAST, [{ startM: 4, endM: 7, direction: "up" }])), "Take the stairs up in 4 m");
  // Without the field, as plans on scenes without levels come.
  assert.equal(instructionText(guide(route, [0, 0], EAST)), "Turn left in 10 m");
  assert.equal(instructionText(guide(route, [0, 0], EAST, undefined)), "Turn left in 10 m");
});

test("turning to face the route comes before a level change", () => {
  const stairs = [{ startM: 2, endM: 4, riseM: -1, direction: "down" }];
  assert.equal(instructionText(guide([[0, 0], [10, 0]], [0, 0], WEST, stairs)), "Turn around");
});

test("distance formatting: one decimal under 10 m, whole metres from there", () => {
  assert.equal(formatDistance(4.34), "4.3 m");
  assert.equal(formatDistance(0), "0.0 m");
  assert.equal(formatDistance(-1), "0.0 m");
  assert.equal(formatDistance(9.94), "9.9 m");
  assert.equal(formatDistance(9.96), "10 m");
  assert.equal(formatDistance(23.4), "23 m");
  assert.equal(instructionText({ action: "Turn left", inM: 3.6 }), "Turn left in 4 m");
  assert.equal(instructionText({ action: "Turn left", inM: 0.2 }), "Turn left in 1 m");
  assert.equal(instructionText({ action: "Turn left", inM: null }), "Turn left");
});
