// The combined navigation collider (collider.glb, tools/collider.py: our mesh with Aholo's voxels)
// against the mesh alone, on the real New Home data, with the viewer's own route grid and collider
// code. The four known problems:
//   (a) the strip in front of the kitchen cabinet: a mesh bump at about (1.67, -2.59) had zero
//       clearance, so the sofa -> cabinet walk stopped at the cabinet's end;
//   (b) Room E was closed even for a 0.1 m body;
//   (c) the camera must still not walk into the sofa or the tables, also above their height;
//   (d) no walking through walls.
//
//   node --test tests/collider.test.mjs
//
// Needs build/assets/new-home-r2/ with mesh_web.glb and collider.glb (a link made by
// tools/collider.py); skipped with a note otherwise.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { BODY_RADIUS_M } from "../src/body.ts";
import { createNavKit, route as gridRoute } from "../src/nav/kit/navkit.js";
import { clearPlannerFor, meshClearanceOfKit } from "../src/nav/clear-planner.ts";
import { gridWithClearance } from "../src/nav/mesh-grid.ts";
import { makeCollider, trianglesFromObject, viewerUnitsPerMetre } from "../src/rooms/mesh.ts";
import { viewerFromFloorOf } from "../src/rooms/model.ts";

const DIR = new URL("../build/assets/new-home-r2/", import.meta.url).pathname;
const skip = !(existsSync(`${DIR}mesh_web.glb`) && existsSync(`${DIR}collider.glb`)) && "no mesh_web.glb / collider.glb in build/assets/new-home-r2 (run tools/collider.py)";
let cache = null;

async function triangles(kit, file) {
  const buf = readFileSync(`${DIR}${file}`);
  const gltf = await new GLTFLoader().parseAsync(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), "");
  return trianglesFromObject(gltf.scene, viewerFromFloorOf(kit));
}

async function load() {
  if (cache) return cache;
  const bundle = JSON.parse(readFileSync(`${DIR}nav_bundle.json`, "utf8"));
  const meta = JSON.parse(readFileSync(`${DIR}meta.json`, "utf8"));
  const pois = JSON.parse(readFileSync(`${DIR}pois.json`, "utf8")).pois;
  const kit = createNavKit(bundle, { viewerFromWorld: meta.viewer_from_world });
  const matrix = viewerFromFloorOf(kit);
  const sets = {};
  let walls = null;
  for (const [name, file] of [["mesh", "mesh_web.glb"], ["combined", "collider.glb"]]) {
    const tris = await triangles(kit, file);
    const body = makeCollider(tris, { viewerFromFloor: matrix });
    sets[name] = { body, clearance: meshClearanceOfKit(kit, body.triangles) };
    if (name === "mesh") {
      // Our mesh's tall parts (a corner above 1.2 m: walls, doors, wardrobes), measured up to 0.5 m.
      const tall = [];
      for (let t = 0; t + 8 < tris.length; t += 9) {
        const high = Math.max(...[0, 3, 6].map((k) => kit.viewerToFloor([tris[t + k], tris[t + k + 1], tris[t + k + 2]])[2]));
        if (high > 1.2) for (let k = 0; k < 9; k++) tall.push(tris[t + k]);
      }
      walls = makeCollider(Float32Array.from(tall), { viewerFromFloor: matrix, radiusM: 0.5 });
    }
  }
  const upm = viewerUnitsPerMetre(matrix);
  cache = { kit, sets, pois, upm, walls, rooms: kit.rooms.filter((r) => r.standing_point) };
  return cache;
}

/** Distance (m, up to 0.5) from a viewer-space point's body to the tall parts of our mesh. */
const wallClearance = (s, p) => s.walls.clearance(p) / s.upm;

const cellOf = (kit, [x, y]) => Math.floor((y - kit.grid.origin_xy[1]) / kit.grid.cell) * kit.grid.nx + Math.floor((x - kit.grid.origin_xy[0]) / kit.grid.cell);
const unreachable = (s, grid) => {
  const out = [];
  for (let i = 0; i < s.rooms.length; i++) for (let j = i + 1; j < s.rooms.length; j++) {
    if (!gridRoute(grid, s.rooms[i].standing_point.xy_m, s.rooms[j].standing_point.xy_m).found) out.push(`${s.rooms[i].id}-${s.rooms[j].id}`);
  }
  return out;
};

/**
 * Walk the body from floor point `from` toward `to` at eye height `heightM`, in short steps.
 * Returns where it ended (floor metres) and, with `measure`, the smallest distance from the body
 * to the tall parts of our mesh along the way.
 */
function push(s, body, from, to, heightM, measure = false) {
  const a = s.kit.floorToViewer([from[0], from[1], heightM]);
  const b = s.kit.floorToViewer([to[0], to[1], heightM]);
  const p = { x: a[0], y: a[1], z: a[2] };
  const steps = 40; // the collider cuts each move into steps of half its radius itself
  let closest = Infinity;
  for (let k = 1; k <= steps; k++) {
    const t = k / steps;
    body.move(p, { x: a[0] + (b[0] - a[0]) * t, y: p.y, z: a[2] + (b[2] - a[2]) * t });
    if (measure) closest = Math.min(closest, wallClearance(s, p));
  }
  const f = s.kit.viewerToFloor([p.x, p.y, p.z]);
  return { end: [f[0], f[1]], closest };
}

/** Distance (m) from a floor point to a POI's box footprint (oriented rectangle; 0 inside). */
function toBox(poi, [x, y]) {
  const { centre_m: c, size_m: size, yaw_rad: yaw = 0 } = poi.box;
  const dx = x - c[0], dy = y - c[1];
  const along = Math.abs(dx * Math.cos(yaw) + dy * Math.sin(yaw)) - size[0] / 2;
  const across = Math.abs(-dx * Math.sin(yaw) + dy * Math.cos(yaw)) - size[1] / 2;
  return Math.hypot(Math.max(along, 0), Math.max(across, 0));
}

test("(a) the strip in front of the cabinet: clearance at (1.67, -2.59) and a mesh-clear route sofa -> cabinet", { skip }, async () => {
  const s = await load();
  // Smallest route clearance within 0.15 m of the spot (the planner's per-cell value).
  const near = [];
  for (let dx = -0.15; dx <= 0.15; dx += 0.05) for (let dy = -0.15; dy <= 0.15; dy += 0.05) if (Math.hypot(dx, dy) <= 0.15) near.push(cellOf(s.kit, [1.67 + dx, -2.59 + dy]));
  const from = s.kit.get("sofa-x-7y+4").standing_point.xy_m;
  const to = s.kit.get("cabinet-x+4y-3").standing_point.xy_m;
  const report = {};
  for (const [name, set] of Object.entries(s.sets)) {
    const planner = clearPlannerFor(s.kit, set.clearance);
    const plan = planner.plan(from, to);
    const around = Math.min(...near.map((i) => set.clearance[i]));
    const at = set.clearance[cellOf(s.kit, [1.67, -2.59])];
    report[name] = { clearance_m: +at.toFixed(3), lowest_within_15cm_m: +around.toFixed(3), tier: plan.found ? planner.tierOfPlan(plan) : null, length_m: plan.found ? +plan.length_m.toFixed(2) : null };
  }
  console.log("  (a)", JSON.stringify(report));
  // With the p3_fd mesh the spot was closed (0.18 m, 0.04 m within 15 cm); the joint-fine-tune mesh
  // of 28 Nov has it open already. The combined collider must leave the body radius either way.
  assert.ok(report.combined.clearance_m >= BODY_RADIUS_M, `the combined collider leaves the body radius there: ${report.combined.clearance_m} m`);
  assert.ok(report.combined.lowest_within_15cm_m >= Math.min(report.mesh.lowest_within_15cm_m, BODY_RADIUS_M) - 0.02, "and no less room around it than the mesh");
  assert.equal(report.combined.tier, 0, "sofa -> cabinet keeps the body clearance (tier 0)");
});

test("(b) Room E is reachable with the body radius, and every room pair a 0.1 m body has", { skip }, async () => {
  const s = await load();
  const report = {};
  for (const [name, set] of Object.entries(s.sets)) {
    report[name] = { "0.1": unreachable(s, gridWithClearance(s.kit.grid, set.clearance, 0.1)), [BODY_RADIUS_M]: unreachable(s, gridWithClearance(s.kit.grid, set.clearance, BODY_RADIUS_M)) };
  }
  console.log("  (b) unreachable room pairs", JSON.stringify(report));
  // With the p3_fd mesh alone Room E was closed for 0.1 m (5 pairs); logged above for the mesh in use.
  assert.deepEqual(report.combined["0.1"], [], "combined: every room pair is linked for a 0.1 m body");
  assert.deepEqual(report.combined[BODY_RADIUS_M], [], `combined: every room pair is linked for a ${BODY_RADIUS_M} m body`);
});

test("(c) the camera cannot walk into the sofas or tables, also above their height", { skip }, async () => {
  const s = await load();
  const targets = s.pois.filter((p) => /sofa|table|bed|armchair/.test(p.id) && p.standing_point && p.box);
  const rows = [];
  for (const poi of targets) {
    const centre = poi.centre_m.slice(0, 2);
    for (const heightM of [1.5, 2.0]) {
      const row = { id: poi.id, heightM, top: +(poi.box.centre_m[2] + poi.box.size_m[2] / 2).toFixed(2) };
      for (const [name, set] of Object.entries(s.sets)) {
        // From the POI's standing point straight at its centre: how far from its box the camera stops.
        const { end } = push(s, set.body, poi.standing_point.xy_m, centre, heightM);
        row[name] = +toBox(poi, end).toFixed(2);
      }
      rows.push(row);
    }
  }
  console.log("  (c) camera axis to the object's box (m) where a straight walk at it stopped (the box is the pipeline's rough estimate):");
  for (const r of rows) console.log(`      ${r.id.padEnd(18)} top ${r.top} m, eye ${r.heightM} m: mesh ${r.mesh}, combined ${r.combined}`);
  // The body radius is 0.2 m; the boxes are rough, so allow 0.1 m into them before calling it a pass-through.
  // Ending inside the box with both colliders (the two armchairs: rough boxes, or open armchair
  // meshes) is how the mesh already was; it is logged, not counted against the combined one.
  const before = rows.filter((r) => r.combined === 0 && r.mesh === 0).map((r) => `${r.id}@${r.heightM}`);
  if (before.length) console.log(`      ends inside the box with both colliders (unchanged): ${before.join(" ")}`);
  const into = rows.filter((r) => r.combined === 0 && r.mesh > 0);
  assert.deepEqual(into.map((r) => `${r.id}@${r.heightM}`), [], "the combined collider lets the axis into no box the mesh kept it out of");
  const through = rows.filter((r) => r.combined < 0.1 && r.mesh >= 0.1);
  assert.deepEqual(through.map((r) => `${r.id}@${r.heightM}`), [], "the combined collider lets the body no deeper into a box than the mesh did");
});

test("(d) no walking through walls: straight walks between room standing points", { skip }, async () => {
  const s = await load();
  const rows = [];
  for (let i = 0; i < s.rooms.length; i++) for (let j = 0; j < s.rooms.length; j++) {
    if (i === j) continue;
    const a = s.rooms[i].standing_point.xy_m, b = s.rooms[j].standing_point.xy_m;
    const row = { pair: `${s.rooms[i].id}->${s.rooms[j].id}` };
    for (const [name, set] of Object.entries(s.sets)) {
      // The body slides along walls, so it may arrive through a doorway; what matters is that it
      // never overlaps a wall on the way: its smallest distance to our mesh's tall parts.
      const { end, closest } = push(s, set.body, a, b, 1.5, true);
      row[name] = { arrived: Math.hypot(end[0] - b[0], end[1] - b[1]) < 0.3, closest: +closest.toFixed(3) };
    }
    rows.push(row);
  }
  const arrived = (name) => rows.filter((r) => r[name].arrived).map((r) => r.pair);
  const lowest = (name) => Math.min(...rows.map((r) => r[name].closest));
  console.log(`  (d) straight walks between room standing points: arrive (slid through doorways) mesh ${arrived("mesh").length}/${rows.length}, combined ${arrived("combined").length} [${arrived("combined").join(" ")}]`);
  console.log(`      closest the body came to a wall (tall parts of our mesh): mesh ${lowest("mesh")} m, combined ${lowest("combined")} m (body radius ${BODY_RADIUS_M} m)`);
  const inWall = rows.filter((r) => r.combined.closest < BODY_RADIUS_M - 0.05).map((r) => `${r.pair} ${r.combined.closest}`);
  assert.deepEqual(inWall, [], "the body never overlaps a wall by more than 5 cm");
});
