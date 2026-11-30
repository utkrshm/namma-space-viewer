// Geometry helpers of the route display: the walked part of a polyline.
//
//   node --test tests/route-geometry.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";
import { upTo } from "../src/nav/minimap-layer.ts";

const length = (line) => line.slice(1).reduce((sum, p, i) => sum + Math.hypot(p[0] - line[i][0], p[1] - line[i][1]), 0);

const L = [[0, 0], [3, 0], [3, 4], [6, 4]]; // 3 + 4 + 3 = 10 m

test("upTo ends exactly at the requested distance", () => {
  for (const d of [0.5, 3, 5, 7, 9.9]) assert.ok(Math.abs(length(upTo(L, d)) - d) < 1e-9, `distance ${d}`);
});

test("upTo keeps the corners it passes and stops inside a leg", () => {
  assert.deepEqual(upTo(L, 5), [[0, 0], [3, 0], [3, 2]]);
});

test("upTo past the end returns the whole polyline; zero returns the start", () => {
  assert.deepEqual(upTo(L, 50), L);
  assert.deepEqual(upTo(L, 0), [[0, 0]]);
});
