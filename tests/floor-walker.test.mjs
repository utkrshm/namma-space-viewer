// The guided walk driven frame by frame on a real three.js camera, the real planner and the
// real navigation grid of the hostel-room capture (no renderer is needed to move a camera).
//
//   node --test tests/floor-walker.test.mjs
//
// Checks what a viewer would notice: the camera stays on walkable floor and at eye height,
// never jumps (speed and turn rate stay bounded, also while easing in from the start pose),
// ends at the destination looking at the object, and reports completion once.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as THREE from "three";
import { FloorWalker } from "../src/nav/floor-walker.ts";
import { RoutePlanner } from "../src/nav/planner.ts";
import { createNavKit } from "../src/nav/kit/navkit.js";

const load = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const bundle = load("vyas-room-r2.nav_bundle.json");
const { viewer_from_world: viewerFromWorld, start_poses: startPoses } = load("vyas-room-r2.viewer.json");

const kit = createNavKit(bundle, { viewerFromWorld });
const planner = new RoutePlanner(kit.grid);
const DT = 1 / 60;

/** Walk a POI from a capture pose; returns the recorded frames. */
function walkTo(poi, pose) {
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(...pose.p);
  camera.quaternion.set(...pose.q);

  const from = kit.floorFromViewerPoint(camera.position.toArray());
  const start = kit.nearestWalkable(from, 1.5);
  const plan = planner.plan(start.xy, kit.resolvePoint(poi));
  assert.ok(plan.found, `no route to ${poi.id}`);

  const yaw = new THREE.Euler().setFromQuaternion(camera.quaternion, "YXZ").y;
  const look = kit.flyTo(poi);
  const walker = new FloorWalker(camera);
  let done = 0;
  walker.onDone = () => (done += 1);
  walker.begin(kit, planner.walk(plan, { startHeading: kit.headingFromYaw(yaw) }), { yaw: look.yaw, pitch: look.pitch });

  const frames = [];
  for (let t = 0; t < 120 && done === 0; t += DT) {
    walker.update(DT);
    const euler = new THREE.Euler().setFromQuaternion(camera.quaternion, "YXZ");
    frames.push({ position: camera.position.clone(), yaw: euler.y, pitch: euler.x });
  }
  return { frames, done, plan, look, start: new THREE.Vector3(...pose.p), eye: kit.eyeHeight() };
}

const wrap = (a) => ((a + 3 * Math.PI) % (2 * Math.PI)) - Math.PI;
const metres = (viewerUnits) => viewerUnits / kit.viewerUnitsPerMetre;

const pois = kit.pois.filter((poi) => poi.standing_point);

for (const [index, pose] of startPoses.entries()) {
  // A few destinations per start pose, spread over the list.
  const chosen = [pois[(index * 3) % pois.length], pois[(index * 3 + 7) % pois.length], pois[(index * 3 + 13) % pois.length]];

  test(`walk from capture pose ${index} to three places: smooth, on the floor, arrives`, () => {
    for (const poi of chosen) {
      const { frames, done, plan, look, eye } = walkTo(poi, pose);
      assert.equal(done, 1, `${poi.id}: onDone must fire exactly once`);

      let worstSpeed = 0;
      let worstTurn = 0;
      for (let i = 0; i < frames.length; i++) {
        const [x, y, z] = frames[i].position.toArray();
        const floor = kit.viewerToFloor([x, y, z]);
        assert.ok(kit.isWalkable([floor[0], floor[1]]), `${poi.id}: camera on a blocked cell at frame ${i} (${floor[0].toFixed(2)}, ${floor[1].toFixed(2)})`);

        if (i === 0) continue;
        worstSpeed = Math.max(worstSpeed, metres(frames[i].position.distanceTo(frames[i - 1].position)) / DT);
        worstTurn = Math.max(worstTurn, Math.abs(wrap(frames[i].yaw - frames[i - 1].yaw)) / DT);
      }

      assert.ok(worstSpeed <= 1.25, `${poi.id}: speed ${worstSpeed.toFixed(2)} m/s`);
      assert.ok(worstTurn <= 6, `${poi.id}: turning ${worstTurn.toFixed(2)} rad/s (a snap)`);

      const last = frames.at(-1);
      const floor = kit.viewerToFloor(last.position.toArray());
      const end = plan.polyline.at(-1);
      assert.ok(Math.hypot(floor[0] - end[0], floor[1] - end[1]) < 0.15, `${poi.id}: ends ${Math.hypot(floor[0] - end[0], floor[1] - end[1]).toFixed(2)} m from the route's end`);
      assert.ok(Math.abs(wrap(last.yaw - look.yaw)) < 0.05, `${poi.id}: does not face the object at the end`);
      const wanted = kit.frames.floorToViewer([floor[0], floor[1], 0])[1] + eye;
      assert.ok(Math.abs(last.position.y - wanted) < 1e-3, `camera height ${last.position.y} instead of ${wanted}`);
    }
  });
}

test("stop keeps the camera where it is and ends the update", () => {
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(...startPoses[0].p);
  camera.quaternion.set(...startPoses[0].q);

  const poi = pois.find((p) => kit.route(kit.floorFromViewerPoint(camera.position.toArray()), p).length_m > 2);
  const plan = planner.plan(kit.nearestWalkable(kit.floorFromViewerPoint(camera.position.toArray()), 1.5).xy, kit.resolvePoint(poi));
  const walker = new FloorWalker(camera);
  let done = 0;
  walker.onDone = () => (done += 1);
  walker.begin(kit, planner.walk(plan), null);
  for (let i = 0; i < 90; i++) walker.update(DT);
  assert.equal(walker.active, true);

  const where = camera.position.clone();
  walker.stop();
  for (let i = 0; i < 600; i++) walker.update(DT);
  assert.equal(walker.active, false);
  assert.ok(camera.position.equals(where), "the camera moved after stop");
  assert.equal(done, 0);
});
