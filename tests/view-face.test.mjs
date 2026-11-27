// The stop of a route to a POI on the real New Home scene: the sofa (Room C) to the kitchen cabinet
// (Room F). The stop must be in the cabinet's room, on the open side of its front face (1-2 m from
// it when the room allows; the galley kitchen does not, see below), and the final view must face it
// without looking down more than 25 degrees. Real grid, real
// mesh (sight lines and body clearance), the planner the viewer uses.
//
//   npm run test:viewface

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { createNavKit, roomAt } from "../src/nav/kit/navkit.js";
import { clearPlannerFor, meshClearanceOfKit } from "../src/nav/clear-planner.ts";
import { parseGlbTriangles, SightIndex } from "../src/nav/sight.ts";
import { RELAXED, ViewGoal, VIEW_RULES } from "../src/nav/view-goal.ts";
import { makeCollider, trianglesFromObject } from "../src/rooms/mesh.ts";
import { viewerFromFloorOf } from "../src/rooms/model.ts";

const DIR = new URL("../build/assets/new-home-r2/", import.meta.url).pathname;
const skip = !existsSync(`${DIR}mesh_web.glb`) && "no New Home mesh in build/assets";

test("sofa -> kitchen cabinet: the stop is in Room F, in front of the cabinet, facing it", { skip }, async () => {
  const bundle = JSON.parse(readFileSync(`${DIR}nav_bundle.json`, "utf8"));
  const meta = JSON.parse(readFileSync(`${DIR}meta.json`, "utf8"));
  const buf = readFileSync(`${DIR}mesh_web.glb`);
  const bytes = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const kit = createNavKit(bundle, { viewerFromWorld: meta.viewer_from_world });
  const gltf = await new GLTFLoader().parseAsync(bytes.slice(0), "");
  const matrix = viewerFromFloorOf(kit);
  const body = makeCollider(trianglesFromObject(gltf.scene, matrix), { viewerFromFloor: matrix });
  const planner = clearPlannerFor(kit, meshClearanceOfKit(kit, body.triangles));
  const sight = new SightIndex(parseGlbTriangles(bytes.slice(0)));

  const cabinet = kit.get("cabinet-x+4y-3");
  const room = kit.rooms.find((r) => r.id === cabinet.room);
  const target = { id: cabinet.id, centre: cabinet.centre_m, box: { centre: cabinet.box.centre_m, size: cabinet.box.size_m, yawRad: cabinet.box.yaw_rad }, room: room.polygon_m };
  const goals = RELAXED.map((level) => new ViewGoal(sight, target, level.rules, (xy) => planner.walkable(xy)));
  const from = kit.get("sofa-x-7y+4").standing_point.xy_m;
  const plan = planner.planToView(from, goals, null, cabinet.standing_point.xy_m, RELAXED.map((l) => l.relaxed));
  assert.ok(plan.found, "a route");
  const used = { ...planner.lastGoal };
  const stop = plan.polyline.at(-1);
  const front = goals[0].front;
  const [cx, cy] = cabinet.box.centre_m;
  const out = (stop[0] - cx) * front.normal[0] + (stop[1] - cy) * front.normal[1];
  const fromFace = out - front.halfDepth;
  const angle = (Math.acos(out / Math.hypot(stop[0] - cx, stop[1] - cy)) * 180) / Math.PI;
  console.log(`  stop ${stop.map((v) => v.toFixed(2))} in ${roomAt(kit.rooms, stop)?.id}; tier ${used.tier}, level ${used.level} (relaxed: ${used.relaxed}); ` +
    `front normal ${front.normal.map((v) => v.toFixed(2))}; ${fromFace.toFixed(2)} m from the face, ${angle.toFixed(0)} deg off its normal; ` +
    `final pitch ${((plan.view.finalPitchRad * 180) / Math.PI).toFixed(1)} deg; ${plan.length_m.toFixed(1)} m`);

  assert.equal(used.tier, 0, "keeps the body clearance");
  assert.notEqual(used.level, null, "ends at a view spot, not the standing point");
  assert.equal(roomAt(kit.rooms, stop)?.id, cabinet.room, "the stop is in the cabinet's room (Room F)");
  // The pipeline's standing point (3.34, -2.40) is behind the counter on the other side: not the front.
  const standing = cabinet.standing_point.xy_m;
  assert.ok((standing[0] - cx) * front.normal[0] + (standing[1] - cy) * front.normal[1] < 0, "the chosen front is not the side of the pipeline's standing point");
  // The cabinet's front opens onto a galley strip (about 1 m wide, towards the fridge) that the room
  // mesh closes off: no body of even 0.1 m clearance gets in (the mesh blocks the way round the
  // cabinet's south end, near (1.67, -2.59)). So with the 0.2 m body kept, the rule gives up the front
  // face (level 4) but keeps the room: the stop is beside the cabinet in Room F, with a clear view,
  // not behind it on the counter side where the pipeline's standing point is.
  const frontSpot = [cx + front.normal[0] * (front.halfDepth + 0.6), cy + front.normal[1] * (front.halfDepth + 0.6)];
  assert.equal(planner.walkable(frontSpot), true, "the galley in front of the cabinet is clear floor");
  const reachFront = planner.planToView(from, [goals[3]], null, null);
  assert.equal(reachFront.found && planner.lastGoal.tier === 0, false, "but no route keeping 0.2 m reaches it");
  const again = planner.planToView(from, goals, null, cabinet.standing_point.xy_m, RELAXED.map((l) => l.relaxed));
  assert.deepEqual(again.polyline.at(-1), stop);
  assert.ok(used.level <= 4 && RELAXED[used.level].rules.sameRoom, "the room is kept");
  assert.ok(out > (standing[0] - cx) * front.normal[0] + (standing[1] - cy) * front.normal[1] + 1.0, "well clear of the back (counter) side");
  const bearing = Math.atan2(cy - stop[1], cx - stop[0]);
  const facing = Math.abs(Math.atan2(Math.sin(plan.view.finalHeadingRad - bearing), Math.cos(plan.view.finalHeadingRad - bearing)));
  assert.ok(facing < 1e-6, "the final view faces the cabinet");
  assert.ok(plan.view.finalPitchRad >= -VIEW_RULES.maxDownPitchRad - 1e-9, "looks down at most 25 deg");
});
