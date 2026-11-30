// Free-fly collision on the real New Home mesh (mesh_web.glb of the rooms_v2 bundle that spacegen
// exported). The camera's body is a vertical capsule: radius BODY_RADIUS_M (src/body.ts, 0.2 m), axis from 0.1 m above the floor
// up to 0.3 m above the eye. Walking into a table, a chair or a wall must stop the body at its
// surface, at any height from the floor to the head, so the camera cannot step over a table top or
// a chair back. Every check measures the body against the mesh triangles themselves, with its own
// copy of the body definition, so a collider that lets the body through fails here.
//
//   npm run test:collision
//
// The bundle folder is outputs/spacegen/r2/rooms_v2/bundle of the main checkout; set ROOMS_BUNDLE to
// use another. Without a bundle the tests are skipped and say so.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { createNavKit } from "../src/nav/kit/navkit.js";
import { distanceSegmentToTriangle } from "../src/rooms/collision.ts";
import { makeCollider, trianglesFromObject, viewerUnitsPerMetre } from "../src/rooms/mesh.ts";
import { viewerFromFloorOf } from "../src/rooms/model.ts";
import { BODY_RADIUS_M } from "../src/body.ts";

const BUNDLE_DIR = process.env.ROOMS_BUNDLE ?? new URL("../../../namma-space-iitb-vyas/outputs/spacegen/r2/rooms_v2/bundle/", import.meta.url).pathname;
const HAVE = existsSync(`${BUNDLE_DIR}/nav_bundle.json`) && existsSync(`${BUNDLE_DIR}/mesh_web.glb`);
const skip = !HAVE && `no bundle with a mesh at ${BUNDLE_DIR}`;

/** The body, in metres (the spec of the camera, not the collider's). */
const RADIUS_M = BODY_RADIUS_M;
const BODY_BOTTOM_M = 0.1;
const BODY_TOP_ABOVE_EYE_M = 0.3;
/** Allowed overlap of the body with an object at the end of a walk (metres). */
const SLACK_M = 0.005;
const STEP_M = 0.05;

let scene = null;

/** The real mesh in viewer space, built once: triangles, the collider, and the frame helpers. */
async function loadScene() {
  if (scene) return scene;
  const bundle = JSON.parse(readFileSync(`${BUNDLE_DIR}/nav_bundle.json`, "utf8"));
  const buffer = readFileSync(`${BUNDLE_DIR}/${bundle.mesh.url}`);
  const gltf = await new GLTFLoader().parseAsync(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength), "");
  const kit = createNavKit(bundle, { viewerFromWorld: bundle.transforms.viewer_from_world, baseUrl: "http://x/" });
  const matrix = viewerFromFloorOf(kit);
  const triangles = trianglesFromObject(gltf.scene, matrix);
  const collider = makeCollider(triangles, { viewerFromFloor: matrix });
  const upm = viewerUnitsPerMetre(matrix);
  const toFloor = new THREE.Matrix4().fromArray(matrix).transpose().invert();
  scene = { bundle, kit, triangles, collider, upm, toFloor, floorY: collider.floorY };
  return scene;
}

/** Floor-frame (metres) point of a viewer-space triangle corner. */
function floorPoint(s, x, y, z) {
  const v = new THREE.Vector3(x, y, z).applyMatrix4(s.toFloor);
  return [v.x, v.y, v.z];
}

/** Viewer-space plan point (x, z) of a floor-frame point in metres, at the given eye height in metres. */
function viewerAt(s, fx, fy, eyeM) {
  const [x, , z] = s.kit.floorToViewer([fx, fy, 0]);
  return { x, y: s.floorY + eyeM * s.upm, z };
}

/** Distance from the body (axis from the floor + bottom to eye + top) at `p` to triangle `t`, metres. */
function bodyDistance(s, p, t, A = {}, B = {}, segOut = {}, triOut = {}) {
  A.x = p.x; A.y = s.floorY + BODY_BOTTOM_M * s.upm; A.z = p.z;
  B.x = p.x; B.y = p.y + BODY_TOP_ABOVE_EYE_M * s.upm; B.z = p.z;
  return distanceSegmentToTriangle(s.triangles, t, A, B, segOut, triOut) / s.upm;
}

/** Triangles of the mesh that make up an object: centroid within `pad` of its footprint, below its top. */
function objectTriangles(s, poi, pad = 0.25) {
  const fp = poi.box.footprint_m;
  const top = poi.box.size_m[2];
  const out = [];
  for (let t = 0; t < s.triangles.length; t += 9) {
    const a = s.triangles;
    const [x, y, z] = [(a[t] + a[t + 3] + a[t + 6]) / 3, (a[t + 1] + a[t + 4] + a[t + 7]) / 3, (a[t + 2] + a[t + 5] + a[t + 8]) / 3];
    const [fx, fy, fz] = floorPoint(s, x, y, z);
    if (fz > top + 0.05 || fz < BODY_BOTTOM_M) continue; // floor-level bumps are floor, not the object
    if (distanceToPolygonXY(fx, fy, fp) > pad) continue;
    out.push(t);
  }
  return out;
}

function distanceToPolygonXY(x, y, polygon) {
  let best = Infinity;
  for (let k = 0; k < polygon.length; k++) {
    const [ax, ay] = polygon[k];
    const [bx, by] = polygon[(k + 1) % polygon.length];
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy || 1e-12;
    const u = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2));
    best = Math.min(best, Math.hypot(x - ax - u * dx, y - ay - u * dy));
  }
  return best;
}

/** Smallest body distance (metres) from `p` to any triangle in `list`. */
function closestTo(s, p, list) {
  let best = Infinity;
  const A = {}, B = {}, S = {}, T = {};
  const yLow = s.floorY + BODY_BOTTOM_M * s.upm, yHigh = p.y + BODY_TOP_ABOVE_EYE_M * s.upm;
  const a = s.triangles;
  const floorTop = s.floorY + BODY_BOTTOM_M * s.upm;
  for (const t of list) {
    // Wholly below the body's lower end is floor (the height limits handle it), not an obstacle.
    if (Math.max(a[t + 1], a[t + 4], a[t + 7]) <= floorTop) continue;
    // Lower bound first: the distance is at least the gap between the triangle's box and the body's box.
    const dx = Math.max(0, Math.min(a[t], a[t + 3], a[t + 6]) - p.x, p.x - Math.max(a[t], a[t + 3], a[t + 6]));
    const dz = Math.max(0, Math.min(a[t + 2], a[t + 5], a[t + 8]) - p.z, p.z - Math.max(a[t + 2], a[t + 5], a[t + 8]));
    const dy = Math.max(0, Math.min(a[t + 1], a[t + 4], a[t + 7]) - yHigh, yLow - Math.max(a[t + 1], a[t + 4], a[t + 7]));
    if (Math.hypot(dx, dy, dz) >= best * s.upm) continue;
    best = Math.min(best, bodyDistance(s, p, t, A, B, S, T));
  }
  return best;
}

/**
 * Walk from `start` (viewer, eye `eyeM`) in a straight line toward plan point `target` (viewer x, z)
 * for `metres`, in steps of STEP_M, through the real collider. Reports where it ends, how far it got
 * and the closest the body came to `list` (metres, surface to axis).
 */
function walkToward(s, start, target, metres, list) {
  const dx = target.x - start.x, dz = target.z - start.z;
  const L = Math.hypot(dx, dz);
  const position = { ...start };
  const frames = Math.round(metres / STEP_M);
  let closest = Infinity;
  for (let i = 0; i < frames; i++) {
    s.collider.move(position, {
      x: position.x + (dx / L) * STEP_M * s.upm,
      y: position.y,
      z: position.z + (dz / L) * STEP_M * s.upm,
    });
    if (list) closest = Math.min(closest, closestTo(s, position, list));
  }
  const moved = Math.hypot(position.x - start.x, position.z - start.z) / s.upm;
  return { end: position, moved, closest };
}

/** Triangles whose box comes within `reach` (viewer units) of the plan point (x, z). */
function trianglesNear(s, x, z, reach) {
  const a = s.triangles;
  const out = [];
  for (let t = 0; t < a.length; t += 9) {
    const xMin = Math.min(a[t], a[t + 3], a[t + 6]), xMax = Math.max(a[t], a[t + 3], a[t + 6]);
    const zMin = Math.min(a[t + 2], a[t + 5], a[t + 8]), zMax = Math.max(a[t + 2], a[t + 5], a[t + 8]);
    if (xMax < x - reach || xMin > x + reach || zMax < z - reach || zMin > z + reach) continue;
    out.push(t);
  }
  return out;
}

/**
 * Walks the body at `eyeM` from a free point on a ring around the object toward its centre, through
 * the collider, and returns the first walk that reaches the object's surface. Other furniture may
 * block some rings, so the search tries several. Returns null when no walk reaches it.
 */
function walkIntoObject(s, centreV, list, eyeM) {
  for (const ringM of [1.0, 1.4, 1.8]) {
    for (let k = 0; k < 24; k++) {
      const ang = (k * Math.PI) / 12;
      const start = {
        x: centreV.x + Math.cos(ang) * ringM * s.upm,
        y: s.floorY + eyeM * s.upm,
        z: centreV.z + Math.sin(ang) * ringM * s.upm,
      };
      const near = trianglesNear(s, centreV.x, centreV.z, (ringM + 0.5) * s.upm);
      if (closestTo(s, start, near) < RADIUS_M + 0.05) continue;
      const walk = walkToward(s, start, centreV, ringM + 0.6, list);
      if (walk.closest <= RADIUS_M + 0.15) return { start, walk, distance: ringM };
    }
  }
  return null;
}

/** Viewer-space plan point of a POI's centre. */
function centreOf(s, poi) {
  const [x, , z] = s.kit.floorToViewer([poi.centre_m[0], poi.centre_m[1], 0]);
  return { x, z };
}

/** The nearest vertical mesh triangle to `p` (viewer), its centre, and the wall triangles around it. */
function wallNear(s, p) {
  const a = s.triangles;
  const isVertical = (t) => {
    const ux = a[t + 3] - a[t], uy = a[t + 4] - a[t + 1], uz = a[t + 5] - a[t + 2];
    const vx = a[t + 6] - a[t], vy = a[t + 7] - a[t + 1], vz = a[t + 8] - a[t + 2];
    const n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    return Math.abs(n[1]) <= 0.3 * Math.hypot(...n);
  };
  const centre = (t) => [(a[t] + a[t + 3] + a[t + 6]) / 3, (a[t + 1] + a[t + 4] + a[t + 7]) / 3, (a[t + 2] + a[t + 5] + a[t + 8]) / 3];
  let best = -1, bestD = Infinity;
  const out = {}, S = {};
  for (let t = 0; t < a.length; t += 9) {
    if (!isVertical(t)) continue;
    const d = distanceSegmentToTriangle(a, t, p, p, S, out);
    if (d < bestD) { bestD = d; best = t; }
  }
  const c0 = centre(best);
  const list = [];
  for (let t = 0; t < a.length; t += 9) {
    if (!isVertical(t)) continue;
    const c = centre(t);
    if (Math.hypot(c[0] - c0[0], c[1] - c0[1], c[2] - c0[2]) < 0.25 * s.upm) list.push(t);
  }
  return { list, point: c0 };
}

// ── Tables, chairs and walls ───────────────────────────────────────────

/** Walks the body at `eyeM` into `list` and checks it stops at the surface, having reached it. */
function assertStopsAt(s, label, list, centreV, eyeM) {
  const found = walkIntoObject(s, centreV, list, eyeM);
  assert.ok(found, `${label} at ${eyeM} m: a walk from a free point reaches its surface`);
  const { walk, distance } = found;
  const gap = walk.closest - RADIUS_M;
  assert.ok(walk.closest >= RADIUS_M - SLACK_M, `${label} at ${eyeM} m: the body went into it (surface ${gap.toFixed(3)} m)`);
  // Stopped: the body did not get through to the object's centre. (With the 0.2 m body it may slide
  // round a small object such as a chair, which moves it sideways but never into the object.)
  const left = Math.hypot(walk.end.x - centreV.x, walk.end.z - centreV.z) / s.upm;
  assert.ok(left > 0.04 + RADIUS_M * 0.5, `${label} at ${eyeM} m: the body was not stopped (ended ${left.toFixed(2)} m from the centre)`);
  return { gap, moved: walk.moved, distance };
}

test("a table stops the body at its surface at 0.9 m, 1.5 m and 1.6 m (real mesh)", { skip }, async () => {
  const s = await loadScene();
  const table = s.bundle.pois.find((p) => p.label === "table");
  const list = objectTriangles(s, table);
  assert.ok(list.length > 200, `the mesh has the table (${list.length} triangles)`);
  const report = [];
  for (const eyeM of [0.9, 1.5, 1.6]) {
    const r = assertStopsAt(s, "table", list, centreOf(s, table), eyeM);
    report.push(`${eyeM} m: surface gap ${r.gap.toFixed(3)} m, stopped after ${r.moved.toFixed(2)} of ${r.distance.toFixed(2)} m`);
  }
  console.log(`  table ${table.id} (${list.length} triangles): ${report.join("; ")}`);
});

test("a chair stops the body at its surface at 0.9 m and 1.6 m (real mesh)", { skip }, async () => {
  const s = await loadScene();
  const chair = s.bundle.pois.find((p) => p.label === "chair");
  const list = objectTriangles(s, chair);
  assert.ok(list.length > 100, `the mesh has the chair (${list.length} triangles)`);
  const report = [];
  for (const eyeM of [0.9, 1.6]) {
    const r = assertStopsAt(s, "chair", list, centreOf(s, chair), eyeM);
    report.push(`${eyeM} m: surface gap ${r.gap.toFixed(3)} m, stopped after ${r.moved.toFixed(2)} of ${r.distance.toFixed(2)} m`);
  }
  console.log(`  chair ${chair.id} (${list.length} triangles): ${report.join("; ")}`);
});

test("a wall stops the body at 0.9 m and 1.5 m (real mesh)", { skip }, async () => {
  const s = await loadScene();
  const wall = wallNear(s, viewerAt(s, s.bundle.start_xy_m[0], s.bundle.start_xy_m[1], 1.5));
  assert.ok(wall.list.length > 20, `the mesh has the wall (${wall.list.length} triangles)`);
  const centre = { x: wall.point[0], z: wall.point[2] };
  const report = [];
  for (const eyeM of [0.9, 1.5]) {
    const r = assertStopsAt(s, "wall", wall.list, centre, eyeM);
    report.push(`${eyeM} m: surface gap ${r.gap.toFixed(3)} m, stopped after ${r.moved.toFixed(2)} of ${r.distance.toFixed(2)} m`);
  }
  console.log(`  wall (${wall.list.length} triangles): ${report.join("; ")}`);
});

// ── Open floor ─────────────────────────────────────────────────────────

test("a 2 m walk over open floor is not stopped (real mesh)", { skip }, async () => {
  const s = await loadScene();
  // Lines start on the capture path (where a camera really was) and run 2 m in one of 24 directions.
  // A line counts as free when the body keeps the radius from every triangle along it.
  const path = s.bundle.camera_path_xy_m;
  const reachXY = 0.3 * s.upm;
  let found = null;
  for (let i = 0; i < path.length && !found; i += 10) {
    for (let k = 0; k < 24 && !found; k++) {
      const ang = (k * Math.PI) / 12;
      const start = viewerAt(s, path[i][0], path[i][1], 1.5);
      const end = { x: start.x + Math.cos(ang) * 2.0 * s.upm, y: start.y, z: start.z + Math.sin(ang) * 2.0 * s.upm };
      const near = trianglesNear(s, (start.x + end.x) / 2, (start.z + end.z) / 2, 1.2 * s.upm + reachXY);
      let free = true;
      for (let j = 0; j <= 40 && free; j++) {
        const p = { x: start.x + ((end.x - start.x) * j) / 40, y: start.y, z: start.z + ((end.z - start.z) * j) / 40 };
        if (closestTo(s, p, near) < RADIUS_M + 0.02) free = false;
      }
      if (free) found = { start, end };
    }
  }
  assert.ok(found, "found a 2 m line on the capture path that is free of mesh triangles");
  const walk = walkToward(s, found.start, { x: found.end.x, z: found.end.z }, 2.0, null);
  console.log(`  open floor: 2.0 m walk moved ${walk.moved.toFixed(2)} m`);
  assert.ok(walk.moved >= 1.95, `the free walk was stopped (moved ${walk.moved.toFixed(2)} m of 2.0)`);
});
