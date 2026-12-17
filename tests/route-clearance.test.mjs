// Guided walks keep the walker's clearance (BODY_RADIUS_M, src/body.ts) from the real New Home
// mesh, and the radius was chosen so no passage a thin body can use is closed. The clearance along
// a walk is measured exactly (the free-fly capsule against the mesh triangles); the planner itself
// uses the fast per-cell clearance of src/nav/mesh-grid.ts, as the viewer does.
//
//   npm run test:routeclear

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { BODY_RADIUS_M } from "../src/body.ts";
import { createNavKit, route as gridRoute } from "../src/nav/kit/navkit.js";
import { clearPlannerFor, meshClearanceOfKit } from "../src/nav/clear-planner.ts";
import { RoutePlanner } from "../src/nav/planner.ts";
import { gridWithClearance } from "../src/nav/mesh-grid.ts";
import { makeCollider, trianglesFromObject, viewerUnitsPerMetre } from "../src/rooms/mesh.ts";
import { viewerFromFloorOf } from "../src/rooms/model.ts";

const DIR = new URL("../build/assets/house/", import.meta.url).pathname;
// The facts below are of the p3_fd mesh (rooms_v2 bundle), the mesh these routes were measured on;
// the site's current mesh (build/assets) may differ. ROUTE_MESH=<glb> uses another one.
const MESH = process.env.ROUTE_MESH ?? new URL("../../../namma-space-iitb-vyas/outputs/spacegen/r2/rooms_v2/bundle/mesh_web.glb", import.meta.url).pathname;
const skip = !existsSync(MESH) && `no New Home mesh at ${MESH}`;
let scene = null;

async function load() {
  if (scene) return scene;
  const bundle = JSON.parse(readFileSync(`${DIR}nav_bundle.json`, "utf8"));
  const meta = JSON.parse(readFileSync(`${DIR}meta.json`, "utf8"));
  const buf = readFileSync(MESH);
  const gltf = await new GLTFLoader().parseAsync(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), "");
  const kit = createNavKit(bundle, { viewerFromWorld: meta.viewer_from_world });
  const matrix = viewerFromFloorOf(kit);
  const triangles = trianglesFromObject(gltf.scene, matrix);
  const body = makeCollider(triangles, { viewerFromFloor: matrix }); // the viewer's collider
  const ruler = makeCollider(triangles, { viewerFromFloor: matrix, radiusM: 0.5 }); // measures up to 0.5 m
  const upm = viewerUnitsPerMetre(matrix);
  const eyeM = kit.eyeHeight() / kit.viewerUnitsPerMetre;
  const exact = (xy) => { const v = kit.floorToViewer([xy[0], xy[1], eyeM]); return ruler.clearance({ x: v[0], y: v[1], z: v[2] }) / upm; };
  const clearance = meshClearanceOfKit(kit, body.triangles);
  scene = { kit, exact, clearance, rooms: kit.rooms.filter((r) => r.standing_point) };
  return scene;
}

/** Smallest exact clearance (m) along a guided walk, and where. */
function walkMinimum(s, planner, plan) {
  const walk = planner.walk(plan);
  let min = Infinity, at = null;
  for (let t = 0; t <= walk.duration_s; t += 1 / 60) {
    const p = walk.at(t);
    const d = s.exact(p.xy);
    if (d < min) [min, at] = [d, p.xy];
  }
  return { min, at };
}

const unreachable = (s, grid) => {
  const out = [];
  for (let i = 0; i < s.rooms.length; i++) for (let j = i + 1; j < s.rooms.length; j++) {
    if (!gridRoute(grid, s.rooms[i].standing_point.xy_m, s.rooms[j].standing_point.xy_m).found) out.push(`${s.rooms[i].id}-${s.rooms[j].id}`);
  }
  return out;
};

test("the sofa-to-cabinet walk keeps the body radius from the mesh (it brushed it before)", { skip }, async () => {
  const s = await load();
  const from = s.kit.get("sofa-x-7y+4").standing_point.xy_m;
  const to = s.kit.get("cabinet-x+4y-3").standing_point.xy_m;

  const before = new RoutePlanner(s.kit.grid);
  const old = walkMinimum(s, before, before.plan(from, to));
  const planner = clearPlannerFor(s.kit, s.clearance);
  const plan = planner.plan(from, to);
  assert.ok(plan.found);
  assert.equal(planner.tierOfPlan(plan), 0, "planned on the mesh-clear cells");
  const now = walkMinimum(s, planner, plan);
  console.log(`  sofa -> cabinet: smallest camera-to-mesh distance ${old.min.toFixed(3)} m before, ${now.min.toFixed(3)} m now (body radius ${BODY_RADIUS_M} m); ${plan.length_m.toFixed(2)} m`);
  assert.ok(old.min < 0.05, "the old walk came within 5 cm of the mesh");
  assert.ok(now.min >= BODY_RADIUS_M - 0.02, `the walk keeps ${BODY_RADIUS_M} m (2 cm tolerance): ${now.min.toFixed(3)} m at ${now.at}`);
});

test("the chosen radius keeps every passage a 0.1 m body has; 0.25 m closes Room C's and Room D's", { skip }, async () => {
  const s = await load();
  const thin = unreachable(s, gridWithClearance(s.kit.grid, s.clearance, 0.1));
  const chosen = unreachable(s, gridWithClearance(s.kit.grid, s.clearance, BODY_RADIUS_M));
  const wide = unreachable(s, gridWithClearance(s.kit.grid, s.clearance, 0.25));
  console.log(`  unreachable room pairs: 0.1 m ${thin.length} [${thin.join(" ")}]; ${BODY_RADIUS_M} m ${chosen.length}; 0.25 m ${wide.length} [${wide.join(" ")}]`);
  assert.deepEqual(chosen, thin, "the body radius closes nothing a thin body can pass");
  assert.ok(wide.includes("Room A-Room C") && wide.some((p) => p.includes("Room D")), "0.25 m cuts off Room C and Room D");
  // Room E is closed in the mesh even for a thin body; routes there fall back to the grid as built.
  const planner = clearPlannerFor(s.kit, s.clearance);
  const toE = planner.plan(s.rooms.find((r) => r.id === "Room A").standing_point.xy_m, s.rooms.find((r) => r.id === "Room E").standing_point.xy_m);
  assert.ok(toE.found && planner.tierOfPlan(toE) === 1, "a route into Room E falls back to the grid as built");
});
