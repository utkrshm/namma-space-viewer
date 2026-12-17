// The planner's grid route (src/nav/grid-route.ts) is the kit's `route` (src/nav/kit/navkit.js),
// result for result, and quicker.
//
//   node --test tests/grid-route.test.mjs
//
// On made-up grids with posts and walls, on the margin grid the planner tries first, on a grid
// with learned cells taken out (blocked-cells.ts), and on New Home's real grid
// (tests/fixtures/house.nav_bundle.json) between random points: walkable ones and any at all
// (snapping, unwalkable ends, unreachable goals). Last, a grid copied with other cells (the
// planner's mesh-clear and level tiers, learned cells) routes by its own clearance, not by the
// penalty the route search cached on the grid it was copied from.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BlockedCells } from "../src/nav/blocked-cells.ts";
import { gridRoute } from "../src/nav/grid-route.ts";
import { isWalkable, makeGrid, route } from "../src/nav/kit/navkit.js";
import { levelGrid } from "../src/nav/levels.ts";
import { gridWithClearance } from "../src/nav/mesh-grid.ts";
import { shrinkGrid } from "../src/nav/planner.ts";

function random(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

/** Random floor points on `grid`: every other one on a walkable cell. */
function* pairs(grid, rand, count) {
  const W = grid.nx * grid.cell, H = grid.ny * grid.cell;
  const point = () => [grid.origin_xy[0] + rand() * W, grid.origin_xy[1] + rand() * H];
  for (let n = 0; n < count; ) {
    const a = point(), b = point();
    if (n % 2 === 0 && !(isWalkable(grid, a[0], a[1]) && isWalkable(grid, b[0], b[1]))) continue;
    n++;
    yield [a, b];
  }
}

function assertSame(grid, rand, count, label) {
  let found = 0;
  for (const [a, b] of pairs(grid, rand, count)) {
    const kit = route(grid, a, b);
    const ours = gridRoute(grid, a, b);
    // Compared as text: on a failure, assert's diff of two long routes takes minutes.
    assert.ok(JSON.stringify(ours) === JSON.stringify(kit), `${label}: ${a} -> ${b}: ${ours.found ? ours.length_m : ours.code} vs the kit's ${kit.found ? kit.length_m : kit.code}`);
    if (kit.found) found++;
  }
  assert.ok(found > count / 5 && found < count, `${label}: ${found} of ${count} found`);
}

/** A made-up grid with clearance like spacegen's: posts, a wall with two doors and a closed room. */
function madeUpGrid(rand) {
  const nx = 80, ny = 60;
  const walk = new Uint8Array(nx * ny).fill(1);
  for (let k = 0; k < 120; k++) walk[Math.floor(rand() * nx * ny)] = 0;
  for (let iy = 0; iy < ny; iy++) if (Math.abs(iy - 15) > 2 && Math.abs(iy - 45) > 1) walk[iy * nx + 40] = 0;
  for (let ix = 0; ix < nx; ix++) walk[ix] = walk[(ny - 1) * nx + ix] = 0;
  // A closed room on the right: nothing outside reaches in.
  for (let iy = 20; iy <= 40; iy++) for (let ix = 55; ix <= 75; ix++) if (iy === 20 || iy === 40 || ix === 55 || ix === 75) walk[iy * nx + ix] = 0;
  const clear = new Uint8Array(nx * ny);
  for (let i = 0; i < clear.length; i++) {
    if (!walk[i]) continue;
    const ix = i % nx, iy = Math.floor(i / nx);
    let d = 1;
    while (d < 8 && [[d, 0], [-d, 0], [0, d], [0, -d]].every(([dx, dy]) => walk[(iy + dy) * nx + ix + dx] === 1 && ix + dx >= 0 && ix + dx < nx)) d++;
    clear[i] = d;
  }
  return { origin_xy: [-2, 1], cell: 0.05, nx, ny, walk, clear, params: { snap_limit: 0.3, clearance_weight: 2, clearance_preferred: 0.3 } };
}

test("made-up grids: the same routes as the kit", () => {
  const rand = random(3);
  for (let k = 0; k < 6; k++) {
    const grid = madeUpGrid(rand);
    assertSame(grid, rand, 60, `grid ${k}`);
    assertSame(shrinkGrid(grid, 0.1), rand, 40, `grid ${k}, margin`);
  }
});

test("New Home: the same routes as the kit, on the grid, the margin grid and with learned cells", () => {
  const bundle = JSON.parse(readFileSync(new URL("./fixtures/house.nav_bundle.json", import.meta.url), "utf8"));
  const grid = makeGrid(bundle.grid);
  const rand = random(17);
  assertSame(grid, rand, 120, "house");
  assertSame(shrinkGrid(grid, 0.1), rand, 60, "house, margin");
  const blocked = new BlockedCells(grid, 0.25);
  for (const [a] of pairs(grid, rand, 6)) blocked.learn({ at: a, target: [a[0] + 0.3, a[1]] });
  assertSame(blocked.apply(grid), rand, 60, "house, learned cells");
});

test("New Home: quicker than the kit", () => {
  const grid = makeGrid(JSON.parse(readFileSync(new URL("./fixtures/house.nav_bundle.json", import.meta.url), "utf8")).grid);
  const list = [...pairs(grid, random(23), 80)].filter((_, i) => i % 2 === 0);
  const time = (fn) => {
    const started = performance.now();
    for (const [a, b] of list) fn(grid, a, b);
    return performance.now() - started;
  };
  time(route), time(gridRoute); // warm up
  const kit = time(route), ours = time(gridRoute);
  console.log(`  ${list.length} routes: kit ${kit.toFixed(0)} ms, ours ${ours.toFixed(0)} ms`);
  // About four times as quick here; only "quicker" is asserted, so a busy machine does not fail it.
  assert.ok(ours < kit, `${ours.toFixed(0)} ms vs the kit's ${kit.toFixed(0)} ms`);
});

test("a grid copied with other cells routes by its own clearance, also after the original was routed on", () => {
  const record = JSON.parse(readFileSync(new URL("./fixtures/house.nav_bundle.json", import.meta.url), "utf8")).grid;
  const fresh = makeGrid(record), used = makeGrid(record);
  const rand = random(29);
  const points = [...pairs(fresh, rand, 40)].filter((_, i) => i % 2 === 0);
  // The route search caches its clearance penalty on the grid it runs on.
  route(used, points[0][0], points[0][1]);
  assert.ok(used.penalty !== undefined, "the kit keeps its penalty on the grid");
  // A made-up mesh clearance (metres per cell), and a made-up level map with a ledge band.
  const clearance = (g) => Float32Array.from(g.walk, (w, i) => (w ? ((i * 7919) % 97) / 100 + g.clear[i] * g.cell : Infinity));
  const levels = (g) => {
    const n = g.nx * g.ny;
    const ledge = new Uint8Array(n);
    for (let i = 0; i < n; i++) if (i % g.nx === Math.floor(g.nx / 2) && Math.floor(i / g.nx) % 5) ledge[i] = 1;
    return { floor: new Float32Array(n), bridge: new Uint8Array(n), ledge, bridgeCount: 0, ledgeCount: 0 };
  };
  const blocked = (g) => {
    const cells = new BlockedCells(g, 0.25);
    cells.learn({ at: points[1][0], target: [points[1][0][0] + 0.3, points[1][0][1]] });
    return cells.apply(g);
  };
  for (const [name, copy] of [["mesh-clear", (g) => gridWithClearance(g, clearance(g), 0.25)], ["levels", (g) => levelGrid(g, levels(g), clearance(g), 0.25)], ["learned cells", blocked]]) {
    const a = copy(fresh), b = copy(used);
    assert.ok(b.penalty === undefined, `${name}: the copy carries the original's cached penalty`);
    for (const [from, to] of points) {
      const got = gridRoute(b, from, to), want = gridRoute(a, from, to);
      assert.ok(JSON.stringify(got) === JSON.stringify(want), `${name}: ${from} -> ${to}: ${got.found ? got.length_m : got.code} m vs ${want.found ? want.length_m : want.code} m`);
    }
  }
});
