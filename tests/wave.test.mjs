// Tests of the reveal wave radius (src/meshview/wave.ts).
//
//   npm run test:wave

import assert from "node:assert/strict";
import { test } from "node:test";
import { coveringRadius, meshShare, Wave } from "../src/meshview/wave.ts";

test("radius grows linearly over the duration", () => {
  const wave = new Wave(6, 1.5);
  wave.setOn(true);
  assert.equal(wave.radius, 0);
  wave.step(0.3);
  assert.ok(Math.abs(wave.radius - 1.2) < 1e-9);
  wave.step(0.5);
  assert.ok(Math.abs(wave.radius - 3.2) < 1e-9);
  wave.step(0.7);
  assert.equal(wave.radius, 6);
  assert.ok(wave.covered && !wave.active);
  wave.step(1);
  assert.equal(wave.radius, 6, "does not grow past the maximum");
});

test("switching off reverses the wave, also from the middle", () => {
  const wave = new Wave(6, 1.5);
  wave.setOn(true);
  wave.step(0.75);
  assert.ok(Math.abs(wave.radius - 3) < 1e-9);
  wave.setOn(false);
  wave.step(0.375);
  assert.ok(Math.abs(wave.radius - 1.5) < 1e-9);
  wave.step(2);
  assert.equal(wave.radius, 0);
  assert.ok(wave.empty && !wave.active);
});

test("a wave that is already off or covered does not run", () => {
  const wave = new Wave(4);
  wave.setOn(false);
  assert.ok(!wave.active);
  wave.setOn(true);
  wave.step(10);
  wave.setOn(true);
  assert.ok(!wave.active);
});

test("covering radius reaches the farthest corner and mesh share falls across the edge", () => {
  assert.ok(Math.abs(coveringRadius([0, 0, 0], [-1, -1, -1], [2, 1, 1], 0.5) - (Math.hypot(2, 1, 1) + 0.5)) < 1e-9);
  assert.equal(meshShare(0, 5, 0.3), 1);
  assert.equal(meshShare(6, 5, 0.3), 0);
  assert.ok(Math.abs(meshShare(5, 5, 0.3) - 0.5) < 1e-9);
});
