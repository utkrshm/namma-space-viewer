// Local floors (tiered scenes, src/floor-height.ts) as the collider sees them, on a made-up scene:
// an upper floor at y = 0 for x < 0 and a lower floor 2 m down for x >= 0, joined by a step,
// with a 1 m seat block, 0.8 m high, on the lower floor. Viewer units are metres (y up).
//
//   npm run test:localfloor

import assert from "node:assert/strict";
import { test } from "node:test";
import { MeshCollider } from "../src/rooms/collision.ts";

const LOW = -2;
const SEAT = { x: 3, half: 0.5, top: LOW + 0.8 };

function quad(out, a, b, c, d) {
  out.push(...a, ...b, ...c, ...a, ...c, ...d);
}

function triangles() {
  const t = [];
  const { x, half: h, top } = SEAT;
  quad(t, [-6, 0, -5], [-6, 0, 5], [0, 0, 5], [0, 0, -5]); // upper floor
  quad(t, [0, LOW, -5], [0, LOW, 5], [8, LOW, 5], [8, LOW, -5]); // lower floor
  quad(t, [0, LOW, -5], [0, 0, -5], [0, 0, 5], [0, LOW, 5]); // the step between them
  quad(t, [x - h, top, -h], [x - h, top, h], [x + h, top, h], [x + h, top, -h]); // seat top
  quad(t, [x - h, LOW, -h], [x + h, LOW, -h], [x + h, top, -h], [x - h, top, -h]);
  quad(t, [x - h, LOW, h], [x - h, top, h], [x + h, top, h], [x + h, LOW, h]);
  quad(t, [x - h, LOW, -h], [x - h, top, -h], [x - h, top, h], [x - h, LOW, h]);
  quad(t, [x + h, LOW, -h], [x + h, LOW, h], [x + h, top, h], [x + h, top, -h]);
  return Float32Array.from(t);
}

function collider(floorAt) {
  return new MeshCollider(triangles(), {
    radius: 0.2,
    minY: 0.3,
    maxY: 2.4,
    floorY: 0,
    bodyBottom: 0.35,
    bodyTop: 0.3,
    floorMargin: 0.5,
    ceilingMargin: 0.15,
    ceilingAbove: 2.0,
    floorAt,
  });
}

const tiered = (x) => (x < 0 ? 0 : LOW);

test("with one floor plane, a seat on the lower floor is not an obstacle (the old behaviour)", () => {
  const c = collider(undefined);
  const p = { x: 1.5, y: LOW + 1.5, z: 0 };
  c.move(p, { x: 4.5, y: LOW + 1.5, z: 0 });
  assert.ok(p.x > 4, `walked through the seat to x ${p.x.toFixed(2)}`);
});

test("with local floors, the seat on the lower floor stops the body", () => {
  const c = collider(tiered);
  const p = { x: 1.5, y: LOW + 1.5, z: 0 };
  c.move(p, { x: 4.5, y: LOW + 1.5, z: 0 });
  assert.ok(p.x < SEAT.x - SEAT.half, `stopped before the seat at x ${p.x.toFixed(2)}`);
});

test("with local floors, the camera height range and the ground follow the floor under it", () => {
  const c = collider(tiered);
  assert.equal(c.floorAt(-3, 0), 0);
  assert.equal(c.floorAt(3, 3), LOW);
  assert.equal(c.groundBelow(6, LOW + 1, 3), LOW, "lower floor under the feet");
  const lower = c.heightLimits(6, LOW + 1.5, 3);
  assert.ok(Math.abs(lower.low - (LOW + 0.5)) < 1e-6, `floor margin above the lower floor: ${lower.low}`);
  assert.ok(Math.abs(lower.high - (LOW + 2.4)) < 1e-6, `top of the height range above the lower floor: ${lower.high}`);
  // Without local floors the same place is capped 2.4 m over the upper floor's plane, not the lower floor.
  assert.ok(Math.abs(collider(undefined).heightLimits(6, LOW + 1.5, 3).high - 2.4) < 1e-6);
});
