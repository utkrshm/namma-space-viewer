// The guided walk driven frame by frame on a real three.js camera, the real planner and the
// real navigation grid of the hostel-room capture (no renderer is needed to move a camera).
//
//   node --test tests/floor-walker.test.mjs
//
// Checks what a viewer would notice: the camera stays on walkable floor and at the height above
// the floor it started the walk with, never jumps (speed and turn rate stay bounded, also while
// easing in from the start pose), ends at the destination looking at the object, and reports
// completion once.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as THREE from "three";
import { FloorHeights } from "../src/floor-height.ts";
import { FloorWalker } from "../src/nav/floor-walker.ts";
import { RoutePlanner } from "../src/nav/planner.ts";
import { createNavKit } from "../src/nav/kit/navkit.js";

const load = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const bundle = load("room.nav_bundle.json");
const { viewer_from_world: viewerFromWorld, start_poses: startPoses } = load("room.viewer.json");

const kit = createNavKit(bundle, { viewerFromWorld });
const planner = new RoutePlanner(kit.grid);
const DT = 1 / 60;

/** Walk a POI from a capture pose (on `walkKit`, default the room's kit); returns the recorded frames. */
function walkTo(poi, pose, walkKit = kit) {
  const kit = walkKit;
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

/** Viewer y of the floor plane under a viewer point. */
const planeY = (position) => {
  const [x, y] = kit.viewerToFloor(position.toArray());
  return kit.frames.floorToViewer([x, y, 0])[1];
};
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
      // One floor plane: the camera keeps the height above it that it started with, on every
      // frame. (This capture's floor plane leans 0.1 % in viewer space, so y itself moves by a
      // few millimetres; on a level floor it does not move at all.)
      const startOffset = pose.p[1] - planeY(new THREE.Vector3(...pose.p));
      const worstOffset = Math.max(...frames.map((frame) => Math.abs(frame.position.y - planeY(frame.position) - startOffset)));
      assert.ok(worstOffset < 1e-4, `${poi.id}: height above the floor moved ${worstOffset} from the start's ${startOffset}`);
      const worstHeight = Math.max(...frames.map((frame) => Math.abs(frame.position.y - pose.p[1])));
      assert.ok(metres(worstHeight) < 0.01, `${poi.id}: camera height moved ${metres(worstHeight).toFixed(4)} m`);
    }
  });
}

test("a walk keeps the camera's start height, also far above eye height", () => {
  const pose = { ...startPoses[0], p: [...startPoses[0].p] };
  pose.p[1] += 0.4 * kit.viewerUnitsPerMetre; // 0.4 m higher than the capture camera
  const startOffset = pose.p[1] - planeY(new THREE.Vector3(...pose.p));
  assert.ok(metres(startOffset - kit.eyeHeight()) > 0.3, "starts well above eye height");
  const { frames, done } = walkTo(pois[5], pose);
  assert.equal(done, 1);
  for (const frame of frames) {
    const offset = frame.position.y - planeY(frame.position);
    assert.ok(Math.abs(offset - startOffset) < 1e-4, `${offset} above the floor instead of ${startOffset}`);
  }
});

test("on a sloping local floor the walk keeps the start's height above the floor under it", () => {
  // The room's bundle with made-up local floors (src/floor-height.ts): rising 0.2 m per metre along x.
  const { nx, ny, cell, origin_xy: origin } = bundle.grid;
  const heights = new Int16Array(nx * ny);
  for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) heights[iy * nx + ix] = Math.round(100 * 0.2 * (origin[0] + (ix + 0.5) * cell));
  const floor = { units: "centimetres, floor frame z", encoding: "int16-le-base64", smoothing_m: 0, b64: Buffer.from(heights.buffer).toString("base64") };
  const sloped = createNavKit({ ...bundle, grid: { ...bundle.grid, floor } }, { viewerFromWorld });
  const heights2 = FloorHeights.ofKit(sloped);
  const floorY = (position) => {
    const [x, y] = sloped.viewerToFloor(position.toArray());
    return sloped.frames.floorToViewer([x, y, heights2.metresAt(x, y)])[1];
  };
  const pose = startPoses[0];
  const startOffset = pose.p[1] - floorY(new THREE.Vector3(...pose.p));
  let climbed = 0;
  for (const poi of [pois[2], pois[9]]) {
    const { frames, done } = walkTo(poi, pose, sloped);
    assert.equal(done, 1);
    for (const frame of frames) {
      const offset = frame.position.y - floorY(frame.position);
      assert.ok(Math.abs(offset - startOffset) < 1e-3, `${poi.id}: ${offset.toFixed(4)} above the floor instead of ${startOffset.toFixed(4)}`);
    }
    climbed = Math.max(climbed, Math.abs(frames.at(-1).position.y - pose.p[1]));
  }
  assert.ok(climbed > 0.05 * sloped.viewerUnitsPerMetre, "the walks change floor height, so the camera follows the slope");
});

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

test("a walk planned again part-way (splice) goes on without a stop, at the start's height", async () => {
  const { continueWalk } = await import("../src/nav/walk-splice.ts");
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(...startPoses[0].p);
  camera.position.y += 0.3 * kit.viewerUnitsPerMetre; // not at eye height: the walk must keep it
  camera.quaternion.set(...startPoses[0].q);
  const startOffset = camera.position.y - planeY(camera.position);
  const here = () => kit.floorFromViewerPoint(camera.position.toArray());
  const poi = pois.find((p) => kit.route(here(), p).length_m > 3);
  const plan = planner.plan(kit.nearestWalkable(here(), 1.5).xy, kit.resolvePoint(poi));
  const walker = new FloorWalker(camera);
  let done = 0;
  walker.onDone = () => (done += 1);
  walker.begin(kit, planner.walk(plan), null);
  for (let i = 0; i < 150; i++) walker.update(DT);
  assert.ok(!walker.blending && walker.speedMps > 0.5, "walking at speed before the splice");

  // Plan again from where the camera is, to the same end, and splice it in.
  const before = camera.position.clone();
  const speed = walker.speedMps;
  const again = planner.plan(here(), plan.polyline.at(-1));
  again.polyline[0] = here();
  const heading = kit.headingFromYaw(new THREE.Euler().setFromQuaternion(camera.quaternion, "YXZ").y);
  walker.splice(continueWalk(planner.walk(again, { startHeading: heading }), { startSpeed: speed, speed: 1.2, accel: 1, lookAhead: 1.2, turnRate: 1.6, startHeading: heading }));
  walker.update(DT);
  const stepM = metres(Math.hypot(camera.position.x - before.x, camera.position.z - before.z));
  assert.ok(Math.abs(stepM - speed * DT) < 0.01, `first step after the splice ${stepM.toFixed(4)} m, expected about ${(speed * DT).toFixed(4)} m`);
  for (let t = 0; t < 60 && done === 0; t += DT) {
    walker.update(DT);
    const offset = camera.position.y - planeY(camera.position);
    assert.ok(Math.abs(offset - startOffset) < 1e-4, `${offset} above the floor instead of ${startOffset}`);
  }
  assert.equal(done, 1, "the spliced walk arrives");
});
