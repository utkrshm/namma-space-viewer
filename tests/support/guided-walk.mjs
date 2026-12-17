// A guided walk as src/nav/director.ts runs it, without the page: the same search
// (src/nav/route-search.ts), the same step guard (src/nav/walk-guard.ts), the same walker
// (src/nav/floor-walker.ts) and splices (src/nav/walk-splice.ts), against the real collider and
// outline (src/scene-boundary.ts). What the director adds on top (the panel, the 3D route) is left
// out; the order of the steps per frame is the director's `update`: the walker's step (a contact
// learns and plans around it, or passes through on a lead-in), then the re-plan every
// WALK_REPLAN_M walked or when the camera strays.

import { readFileSync } from "node:fs";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { FloorHeights, floorMetresAt } from "../../src/floor-height.ts";
import { BlockedCells, replanAfterContact } from "../../src/nav/blocked-cells.ts";
import { WALK_SHAPE, bodyRadiusOfKit, clearPlannerFor, localFloorSetup, meshSurveyOfKit } from "../../src/nav/clear-planner.ts";
import { FloorWalker } from "../../src/nav/floor-walker.ts";
import { locateOnPolyline, polylineLengthM } from "../../src/nav/guidance.ts";
import { createNavKit } from "../../src/nav/kit/navkit.js";
import { WALKING_SPEED_MPS } from "../../src/nav/planner.ts";
import { RouteSearch } from "../../src/nav/route-search.ts";
import { SightIndex, parseGlbTriangles } from "../../src/nav/sight.ts";
import { VIEW_RULES } from "../../src/nav/view-goal.ts";
import { WalkGuard } from "../../src/nav/walk-guard.ts";
import { continueWalk, takesReplan } from "../../src/nav/walk-splice.ts";
import { makeCollider, trianglesFromObject } from "../../src/rooms/mesh.ts";
import { viewerFromFloorOf } from "../../src/rooms/model.ts";
import { sceneBoundary } from "../../src/scene-boundary.ts";
import { WalkableArea } from "../../src/walkable.ts";

// The director's constants (src/nav/director.ts).
const WALK_REPLAN_M = 0.25, WALK_STRAY_M = 0.06, WALK_DIFFERS_M = 0.15, WALK_REPLAN_END_M = 0.6, MAX_CONTACTS = 80, ARRIVE_ON_FOOT_M = 0.3;

/** A PNG's red channel > 127 as 0/1 cells, row-major from the top (as WalkableArea.load reads it). Only 8-bit RGB(A)/grey PNGs. */
async function pngMask(path) {
  const { inflateSync } = await import("node:zlib");
  const bytes = readFileSync(path);
  let o = 8, width = 0, height = 0, type = 0;
  const idat = [];
  while (o < bytes.length) {
    const length = bytes.readUInt32BE(o), kind = bytes.toString("latin1", o + 4, o + 8);
    if (kind === "IHDR") { width = bytes.readUInt32BE(o + 8); height = bytes.readUInt32BE(o + 12); type = bytes[o + 17]; if (bytes[o + 16] !== 8) throw new Error("only 8-bit PNGs"); }
    if (kind === "IDAT") idat.push(bytes.subarray(o + 8, o + 8 + length));
    o += 12 + length;
  }
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[type];
  if (!channels) throw new Error(`PNG colour type ${type}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const rows = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x];
      const a = x >= channels ? rows[y * stride + x - channels] : 0, b = y ? rows[(y - 1) * stride + x] : 0, c = x >= channels && y ? rows[(y - 1) * stride + x - channels] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      rows[y * stride + x] = (v + [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter]) & 255;
    }
  }
  const cells = new Uint8Array(width * height);
  for (let i = 0; i < cells.length; i++) cells[i] = rows[i * channels] > 127 ? 1 : 0;
  return cells;
}

/** A scene as the viewer loads it: kit, collider (collider.glb, else the bundle's mesh), outline, planner, sight. */
export async function loadWalkScene(dir) {
  const bundle = JSON.parse(readFileSync(`${dir}nav_bundle.json`, "utf8"));
  const meta = JSON.parse(readFileSync(`${dir}meta.json`, "utf8"));
  const kit = createNavKit(bundle, { viewerFromWorld: meta.viewer_from_world });
  let glb;
  try { glb = readFileSync(`${dir}collider.glb`); } catch { glb = readFileSync(`${dir}${bundle.mesh.url}`); }
  const gltf = await new GLTFLoader().parseAsync(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength), "");
  const matrix = viewerFromFloorOf(kit);
  const all = trianglesFromObject(gltf.scene, matrix);
  const heights = FloorHeights.ofKit(kit);
  const collider = makeCollider(all, { viewerFromFloor: matrix, ...localFloorSetup(kit, all) }); // as src/rooms/layer.ts
  const survey = meshSurveyOfKit(kit, collider.triangles, all);
  const planner = clearPlannerFor(kit, survey.clear, undefined, survey.levels);
  const outline = new WalkableArea(meta.walkable, await pngMask(`${dir}${meta.walkable.url}`));
  if (heights) outline.localFloor = (x, z) => heights.viewerY(x, z);
  const area = sceneBoundary(outline, collider, meta.bounds);
  const mesh = readFileSync(`${dir}mesh_web.glb`);
  const sight = new SightIndex(parseGlbTriangles(mesh.buffer.slice(mesh.byteOffset, mesh.byteOffset + mesh.byteLength)));
  const poses = JSON.parse(readFileSync(`${dir}poses.json`, "utf8")).frames;
  return { bundle, meta, kit, all, collider, survey, planner, area, sight, poses, heights };
}

/** The view target of a POI (src/nav/director.ts viewTargetOf). */
function viewTargetOf(poi, kit) {
  const box = poi.box;
  const room = kit.rooms.find((r) => r.id === poi.room);
  return { id: poi.id, centre: poi.centre_m, box: box.size_m && box.yaw_rad !== undefined ? { centre: box.centre_m ?? poi.centre_m, size: box.size_m, yawRad: box.yaw_rad } : null, room: room ? room.polygon_m : null };
}

/**
 * "Walk there" from a camera pose (viewer position array, THREE.Quaternion) to a POI (or a floor point [x, y]), run at 60
 * frames a second until it arrives, gives up or `maxS` passes. Returns what happened: arrived or
 * the message shown, the tier of the first plan, its level changes, contacts, splices, lead-in
 * passes, the walk's largest change of the camera's height above the local floor (m), the end.
 */
export function walkThere(scene, position, quaternion, poi, { maxS = 240 } = {}) {
  const { kit, planner, area, collider, sight } = scene;
  const unit = kit.viewerUnitsPerMetre;
  const camera = new THREE.PerspectiveCamera();
  camera.position.fromArray(position);
  camera.quaternion.copy(quaternion);
  area.move(camera.position, camera.position.clone()); // controls.syncFromCamera
  const toFloor = (p) => kit.floorFromViewerPoint([p.x, p.y, p.z]);
  const heading = () => kit.headingFromYaw(new THREE.Euler().setFromQuaternion(camera.quaternion, "YXZ").y);
  const search = new RouteSearch(kit, planner, sight, new BlockedCells(kit.grid, bodyRadiusOfKit(kit)));
  // A floor point [x, y] is a spot picked on the plan (no view); a POI ends where it is in view.
  const destination = Array.isArray(poi) ? { point: poi, view: null } : { point: kit.resolvePoint(poi) ?? poi.centre_m.slice(0, 2), view: viewTargetOf(poi, kit) };
  const out = { arrived: false, message: null, tier: null, levelChanges: [], crossesDrop: false, contacts: 0, splices: 0, passes: 0, replanMs: [], heightDriftM: 0, end: null, seconds: 0 };

  let plan = search.planOrExplain(destination, null, toFloor(camera.position), heading(), 0);
  if (!plan.found) return { ...out, message: plan.message };
  out.tier = search.planner().tierOfPlan(plan);
  out.levelChanges = (plan.levelChanges ?? []).map((c) => c.text);
  out.crossesDrop = plan.crossesDrop === true;

  const guard = new WalkGuard({
    move: () => (p, t) => area.move(p, t),
    free: (p) => collider.clearance(p) >= collider.radius - 0.01 * unit && planner.onAnyTier(toFloor(p)),
    toFloor,
    unitsPerMetre: () => unit,
  });
  const walker = new FloorWalker(camera);
  walker.move = (p, t) => guard.step(p, t);
  let done = false, currentWalk = null, replannedAtM = 0;
  const finish = (fields) => { Object.assign(out, fields); done = true; walker.stop(); guard.end(); };
  const spliceWalk = (next) => {
    const here = toFloor(camera.position);
    const first = next.polyline[0];
    const rest = next.polyline.length > 1 && Math.hypot(first[0] - here[0], first[1] - here[1]) < 2 * kit.grid.cell ? next.polyline.slice(1) : next.polyline;
    next.polyline = [here, ...rest];
    next.length_m = polylineLengthM(next.polyline);
    next.duration_s = next.length_m / WALKING_SPEED_MPS;
    const h = heading();
    const walk = continueWalk(search.planner().walk(next, { startHeading: h }), { startSpeed: walker.speedMps, speed: WALKING_SPEED_MPS, accel: 1, lookAhead: WALK_SHAPE.lookAhead, turnRate: WALK_SHAPE.turnRate, startHeading: h });
    walker.splice(walk);
    guard.begin(camera.position);
    currentWalk = walk;
    replannedAtM = 0;
    plan = next;
    out.splices++;
  };
  walker.onDone = () => finish({ arrived: true });
  walker.onBlocked = () => {
    const contact = guard.takeContact();
    if (contact === "pass") { out.passes++; return; }
    if (!contact || ++out.contacts > MAX_CONTACTS) return finish({ message: search.planOrExplain(destination, null, toFloor(camera.position), heading(), out.contacts).message ?? "no way" });
    const started = performance.now();
    let result = replanAfterContact(search.blocked, contact, () => search.planExhaustive(destination, plan, toFloor(camera.position), heading()));
    const quick = result?.found ?? null;
    if (!result || !result.found) result = search.planOrExplain(destination, plan, toFloor(camera.position), heading(), out.contacts);
    out.replanMs.push(Math.round(performance.now() - started));
    if (process.env.WALK_LOG) console.log(`contact ${out.contacts} at ${contact.at.map((v) => v.toFixed(2))}: quick ${quick} -> ${result.found} tier ${result.found ? search.planner().tierOfPlan(result) : "-"} ${out.replanMs.at(-1)} ms`);
    if (!result.found) return finish({ message: result.message });
    if (result.length_m < ARRIVE_ON_FOOT_M) return finish({ arrived: true });
    spliceWalk(result);
  };
  const look = plan.view ? { yaw: kit.yawFromHeading(plan.view.finalHeadingRad), pitch: Math.max(plan.view.finalPitchRad, -VIEW_RULES.maxDownPitchRad) } : null;
  currentWalk = search.planner().walk(plan, { startHeading: heading() });
  walker.begin(kit, currentWalk, look);
  guard.begin(camera.position);
  const offset = walker["heightOffset"];
  const floorY = (xy) => kit.frames.floorToViewer([xy[0], xy[1], floorMetresAt(kit, xy[0], xy[1])])[1];

  const dt = 1 / 60;
  for (let frame = 0; !done && frame < maxS * 60; frame++) {
    out.seconds += dt;
    walker.update(dt);
    if (done || !walker.active) break;
    const here = toFloor(camera.position);
    out.heightDriftM = Math.max(out.heightDriftM, Math.abs(camera.position.y - floorY(here) - offset) / unit);
    // The director's replanWalk.
    const remaining = plan.length_m - (walker.totalM > 0 ? walker.distanceM / walker.totalM : 0) * plan.length_m;
    if (walker.blending || currentWalk.length_m - walker.distanceM < WALK_REPLAN_END_M) continue;
    const strayed = locateOnPolyline(currentWalk.path, here).offM > WALK_STRAY_M;
    if (!strayed && walker.distanceM - replannedAtM < WALK_REPLAN_M) continue;
    replannedAtM = walker.distanceM;
    const result = search.planToStop(plan, search.startOf(here));
    if (result.found && takesReplan(plan, result, remaining, strayed, WALK_DIFFERS_M)) spliceWalk(result);
  }
  if (!done) out.message ??= "still walking";
  const end = toFloor(camera.position);
  const stop = plan.found ? (plan.view?.stop ?? plan.polyline[plan.polyline.length - 1]) : end;
  out.end = end;
  out.offStopM = Math.hypot(end[0] - stop[0], end[1] - stop[1]);
  return out;
}

/** The capture camera's pose nearest to time `t` (viewer position array, THREE.Quaternion). */
export function capturePose(scene, t) {
  const pose = scene.poses.reduce((a, b) => (Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a));
  return { t: pose.t, position: pose.p, quaternion: new THREE.Quaternion(...pose.q) };
}

/**
 * Free fly with W held (src/controls.ts): from floor point `from` at `eyeM` above the local floor,
 * steps of `stepM` towards each point of `towards` in turn (floor frame), each through the live
 * boundary, at `eyeM` above the local floor. Stops after `stall`
 * steps that each make less than half their way. Returns how far it got along the points (m),
 * whether it reached the last one, and the end.
 */
export function flyAlong(scene, from, towards, { eyeM = 1.2, stepM = 0.03, stall = 10, maxM = 60 } = {}) {
  const { kit, area, heights } = scene;
  const unit = kit.viewerUnitsPerMetre;
  const p = new THREE.Vector3(...kit.frames.floorToViewer([from[0], from[1], heights.metresAt(from[0], from[1]) + eyeM]));
  area.move(p, p.clone());
  let stuck = 0, travelled = 0, k = 0;
  while (k < towards.length && stuck < stall && travelled < maxM) {
    const here = kit.floorFromViewerPoint([p.x, p.y, p.z]);
    const goal = towards[k];
    const left = Math.hypot(goal[0] - here[0], goal[1] - here[1]);
    if (left < 0.1) { k++; continue; }
    const s = Math.min(stepM, left);
    const next = [here[0] + ((goal[0] - here[0]) * s) / left, here[1] + ((goal[1] - here[1]) * s) / left];
    const target = p.clone();
    const t = kit.frames.floorToViewer([next[0], next[1], 0]);
    target.x = t[0];
    target.z = t[2];
    // The visitor's height above the local floor (the controls follow the floor's changes; here the
    // height is set each step, so a push up by the boundary's floor limit does not carry on).
    target.y = area.floorAt(target.x, target.z) + eyeM * unit;
    const before = p.clone();
    area.move(p, target);
    const want = Math.hypot(target.x - before.x, target.z - before.z), got = Math.hypot(p.x - before.x, p.z - before.z);
    travelled += got / unit;
    stuck = got < want / 2 ? stuck + 1 : 0;
  }
  return { reached: k >= towards.length, travelledM: travelled, end: kit.floorFromViewerPoint([p.x, p.y, p.z]), position: p };
}
