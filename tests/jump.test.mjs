// Standing on things (the J jump, src/controls.ts) as the collider sees it, on a made-up scene:
// a floor and a 1 m square table, 0.75 m high. Viewer units are metres here (y up, floor at 0).
//
//   npm run test:jump

import assert from "node:assert/strict";
import { test } from "node:test";
import { MeshCollider } from "../src/rooms/collision.ts";

const TABLE = { half: 0.5, top: 0.75 };

/** Two triangles of the rectangle with corners a, b, c, d, in order (the winding sets the normal). */
function quad(out, a, b, c, d) {
  out.push(...a, ...b, ...c, ...a, ...c, ...d);
}

function scene() {
  const t = [];
  const { half: h, top: y } = TABLE;
  // Floor, facing up (corners go -z to +z first, so the normal is +y).
  quad(t, [-5, 0, -5], [-5, 0, 5], [5, 0, 5], [5, 0, -5]);
  // Table top, facing up, and its four sides.
  quad(t, [-h, y, -h], [-h, y, h], [h, y, h], [h, y, -h]);
  quad(t, [-h, 0, -h], [h, 0, -h], [h, y, -h], [-h, y, -h]);
  quad(t, [-h, 0, h], [-h, y, h], [h, y, h], [h, 0, h]);
  quad(t, [-h, 0, -h], [-h, y, -h], [-h, y, h], [-h, 0, h]);
  quad(t, [h, 0, -h], [h, 0, h], [h, y, h], [h, y, -h]);
  return new MeshCollider(Float32Array.from(t), {
    radius: 0.2,
    minY: 0.3,
    maxY: 2.4,
    floorY: 0,
    bodyBottom: 0.1,
    bodyTop: 0.3,
    floorMargin: 0.5,
    ceilingMargin: 0.15,
    ceilingAbove: 2.0,
  });
}

test("the ground under the feet is the table top over the table and the floor elsewhere", () => {
  const c = scene();
  assert.ok(Math.abs(c.groundBelow(0, 1.0, 0) - TABLE.top) < 1e-6, "feet above the table stand on it");
  assert.equal(c.groundBelow(0, 0.5, 0), 0, "feet below the table top do not stand on it");
  assert.equal(c.groundBelow(2, 1.0, 2), 0, "beside the table, the floor");
  assert.equal(c.groundBelow(20, 1.0, 20), 0, "off the mesh, the floor plane");
});

test("standing on the table, the body walks across it without being pushed off", () => {
  const c = scene();
  const eye = 1.5;
  const p = { x: -0.3, y: TABLE.top + eye, z: 0 };
  c.move(p, { x: 0.3, y: p.y, z: 0 }, TABLE.top);
  assert.ok(Math.abs(p.x - 0.3) < 1e-6 && Math.abs(p.z) < 1e-6, `ended at ${p.x}, ${p.z}`);
  assert.ok(Math.abs(p.y - (TABLE.top + eye)) < 1e-6, "the height is the caller's while standing");
});

test("a body with its feet on the floor is still stopped by the table's side", () => {
  const c = scene();
  const p = { x: -1.5, y: 1.5, z: 0 };
  c.move(p, { x: 0, y: 1.5, z: 0 }, 0);
  assert.ok(p.x <= -TABLE.half - 0.2 + 0.005, `the body went into the table: x = ${p.x}`);
});
