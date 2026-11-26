// Tests of the room features on the real New Home bundle that spacegen exported (rooms_v2):
// room list order, room names (persistence, export round trip), doorway markers, room pictures,
// and mesh collision on the real GLB. No mocks.
//
//   npm run test:rooms
//
// The bundle folder is outputs/spacegen/r2/rooms_v2/bundle of the main checkout; set
// ROOMS_BUNDLE to use another. Without a bundle the tests are skipped and say so.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { createNavKit } from "../src/nav/kit/navkit.js";
import { exportEdits, importEdits, loadEdits, saveEdits } from "../src/poi/io.ts";
import { applyEdits, editCount, emptyEdits } from "../src/poi/model.ts";
import { searchPlaces } from "../src/poi/search.ts";
import { distanceToTriangle, segmentHitsTriangle } from "../src/rooms/collision.ts";
import { makeCollider, trianglesFromObject, viewerUnitsPerMetre } from "../src/rooms/mesh.ts";
import {
  DOORWAY_MARKER_HEIGHT_M,
  compareRoomIds,
  displayName,
  doorwayMarkerPosition,
  doorwaysOf,
  orderedRooms,
  renameRoom,
  roomPictures,
  viewerFromFloorOf,
} from "../src/rooms/model.ts";

const BUNDLE_DIR = process.env.ROOMS_BUNDLE ?? new URL("../../../namma-space-iitb-vyas/outputs/spacegen/r2/rooms_v2/bundle/", import.meta.url).pathname;
const HAVE = existsSync(`${BUNDLE_DIR}/nav_bundle.json`);
const skip = !HAVE && `no bundle at ${BUNDLE_DIR}`;
const bundle = HAVE ? JSON.parse(readFileSync(`${BUNDLE_DIR}/nav_bundle.json`, "utf8")) : null;
const kitOf = (b = bundle) => createNavKit(b, { viewerFromWorld: b.transforms.viewer_from_world, baseUrl: "http://x/" });

/** Small seeded generator, so the random moves are the same every run. */
function seeded(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function inside(poly, [x, y]) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

// ── Room list ───────────────────────────────────────────────────────────

test("rooms are listed Room A, Room B, ... and Room AA comes after Room Z", () => {
  const ids = ["Room AA", "Room C", "Room Z", "Room A", "Room B"];
  assert.deepEqual(orderedRooms(ids.map((id) => ({ id }))).map((r) => r.id), ["Room A", "Room B", "Room C", "Room Z", "Room AA"]);
  assert.ok(compareRoomIds("Room B", "Room AA") < 0);
});

test("the bundle's rooms are generic and listed in letter order", { skip }, () => {
  const rooms = orderedRooms(bundle.rooms);
  assert.deepEqual(rooms.map((r) => r.id), ["Room A", "Room B", "Room C", "Room D", "Room E", "Room F"]);
  assert.ok(rooms.every((r) => r.label === r.id && r.aliases.length === 0), "no guessed names");
  // Letter order is the backend's area order at split time (largest first); the final areas
  // differ a little, so check that the first room is the largest only loosely.
  assert.ok(rooms[0].area_m2 >= Math.max(...rooms.map((r) => r.area_m2)) - 0.01);
});

// ── Names ───────────────────────────────────────────────────────────────

class Store {
  items = new Map();
  getItem(k) { return this.items.get(k) ?? null; }
  setItem(k, v) { this.items.set(k, v); }
  removeItem(k) { this.items.delete(k); }
}

test("room names persist in storage and are applied to rooms and search", { skip }, () => {
  const store = new Store();
  let edits = emptyEdits("new-home-r2");
  edits = { ...edits, rooms: renameRoom(edits.rooms, "Room B", "Bedroom 1") };
  edits = { ...edits, rooms: renameRoom(edits.rooms, "Room A", "Dining room") };
  saveEdits(store, edits);
  assert.equal(editCount(edits), 2);

  // A new page load reads the same names back.
  const back = loadEdits(store, "new-home-r2");
  assert.deepEqual(back.rooms, { "Room B": "Bedroom 1", "Room A": "Dining room" });
  const merged = applyEdits(bundle, back);
  assert.equal(merged.rooms.find((r) => r.id === "Room B").label, "Bedroom 1");
  assert.ok(merged.rooms.find((r) => r.id === "Room B").aliases.includes("Room B"));
  assert.equal(displayName({ id: "Room C", label: "Room C" }, back.rooms), "Room C");
  assert.equal(merged.rooms.length, bundle.rooms.length);

  // Search finds the room by its new name and by the old generic id.
  const kit = createNavKit(merged, { viewerFromWorld: bundle.transforms.viewer_from_world });
  assert.equal(searchPlaces(kit, "bedroom 1", 3)[0].id, "Room B");
  assert.equal(searchPlaces(kit, "Room B", 3)[0].id, "Room B");

  // Clearing a name restores the generic one and empties storage.
  const cleared = { ...back, rooms: renameRoom(renameRoom(back.rooms, "Room A", ""), "Room B", "  ") };
  saveEdits(store, cleared);
  assert.equal(store.items.size, 0);
  assert.equal(applyEdits(bundle, cleared).rooms[0].label, "Room A");
});

test("export writes the names under the room entries and import reads them back", { skip }, () => {
  const edits = { ...emptyEdits("new-home-r2"), rooms: { "Room C": "Living room", "Room F": "Kitchen" } };
  const exported = exportEdits(bundle, edits);
  const entry = exported.rooms.find((r) => r.id === "Room C");
  assert.equal(entry.label, "Living room");
  assert.equal(entry.id, "Room C");
  assert.deepEqual(Object.keys(exported).sort(), ["exported_by", "frame", "manual", "pois", "rooms", "scene", "search", "version"]);
  assert.deepEqual(exported.manual.rooms.map((r) => r.label).sort(), ["Kitchen", "Living room"]);
  assert.ok(exported.rooms.find((r) => r.id === "Room D").label === "Room D");

  const text = JSON.stringify(exported);
  const again = importEdits(kitOf(), "new-home-r2", text);
  assert.deepEqual(again.rooms, edits.rooms);
  assert.deepEqual(exportEdits(bundle, again).rooms.map((r) => r.label), exported.rooms.map((r) => r.label));

  // A bare manual layer (backend `pois_manual.json`) with a room name works too.
  const room = bundle.rooms.find((r) => r.id === "Room B");
  const layer = JSON.stringify({ version: 1, rooms: [{ at: room.standing_point.xy_m, label: "Bedroom 1", aliases: [] }] });
  assert.deepEqual(importEdits(kitOf(), "new-home-r2", layer).rooms, { "Room B": "Bedroom 1" });
});

// ── Doorway markers ─────────────────────────────────────────────────────

test("every doorway has a marker at its centre, between its two rooms", { skip }, () => {
  const kit = kitOf();
  const doors = doorwaysOf(bundle);
  assert.ok(doors.length >= 1);
  const ids = new Set(bundle.rooms.map((r) => r.id));
  const upm = kit.viewerUnitsPerMetre;
  for (const door of doors) {
    assert.ok(door.rooms.every((id) => ids.has(id)) && door.rooms[0] !== door.rooms[1], door.id);
    assert.ok(door.width_m > 0.3 && door.width_m < 3, `${door.id} width ${door.width_m}`);

    const marker = doorwayMarkerPosition(kit, door);
    const floor = kit.viewerToFloor(marker);
    assert.ok(Math.abs(floor[0] - door.centre_m[0]) < 1e-3 && Math.abs(floor[1] - door.centre_m[1]) < 1e-3, `${door.id} round trip`);
    assert.ok(Math.abs(floor[2] - DOORWAY_MARKER_HEIGHT_M) < 1e-3);
    // y is up in the viewer: the marker stands DOORWAY_MARKER_HEIGHT_M above the floor point.
    const onFloor = kit.floorToViewer([door.centre_m[0], door.centre_m[1], 0]);
    assert.ok(Math.abs(marker[1] - onFloor[1] - DOORWAY_MARKER_HEIGHT_M * upm) < 1e-6);

    // The doorway touches both rooms: within half its width plus a wall of 0.4 m of each polygon.
    for (const id of door.rooms) {
      const room = bundle.rooms.find((r) => r.id === id);
      const near = Math.min(...room.polygon_m.map(([x, y]) => Math.hypot(x - door.centre_m[0], y - door.centre_m[1])));
      assert.ok(inside(room.polygon_m, door.centre_m) || near < door.width_m + 0.4, `${door.id} near ${id} (${near.toFixed(2)} m)`);
    }
  }
});

// ── Room pictures ───────────────────────────────────────────────────────

test("each room has up to 12 pictures taken inside it, with a time and a small file", { skip }, () => {
  for (const room of bundle.rooms) {
    const images = room.room_images;
    assert.ok(images.length > 0 && images.length <= 12, `${room.id}: ${images.length}`);
    for (const image of images) {
      assert.ok(inside(room.polygon_m, image.centre_m), `${room.id}: ${image.frame} is outside the room`);
      assert.ok(image.t_s >= 0);
      assert.ok(image.thumbnail && existsSync(`${BUNDLE_DIR}/${image.thumbnail}`), image.thumbnail);
      assert.ok(readFileSync(`${BUNDLE_DIR}/${image.thumbnail}`).length < 30_000, "thumbnail stays small");
    }
    const times = images.map((i) => i.t_s);
    assert.deepEqual(times, [...times].sort((a, b) => a - b), "in capture order");
    assert.equal(roomPictures(room, "http://x/").length, images.length);
  }
  assert.equal(roomPictures(bundle.rooms[0], "http://x/")[0].time.includes(":"), true);
});

// ── Mesh collision ──────────────────────────────────────────────────────

test("20 straight moves inside the rooms never cross a wall of the real mesh", { skip: skip || !existsSync(`${BUNDLE_DIR}/${bundle?.mesh?.url}`) && "no mesh in the bundle" }, async () => {
  const buffer = readFileSync(`${BUNDLE_DIR}/${bundle.mesh.url}`);
  const gltf = await new GLTFLoader().parseAsync(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength), "");
  const kit = kitOf();
  // The viewer derives the floor -> viewer matrix from its nav kit; it must equal the bundle's copy.
  const matrix = viewerFromFloorOf(kit);
  bundle.transforms.viewer_from_floor.forEach((v, i) => assert.ok(Math.abs(v - matrix[i]) < 1e-6, `matrix[${i}]`));
  const triangles = trianglesFromObject(gltf.scene, matrix);
  const collider = makeCollider(triangles, { viewerFromFloor: matrix });
  const upm = viewerUnitsPerMetre(matrix);
  assert.ok(collider.walls.length / 9 > 1000, "the mesh has walls");
  assert.ok(Math.abs(collider.radius / upm - 0.1) < 1e-9);

  const rand = seeded(20260611);
  const walls = collider.walls;
  const crosses = (p, q) => {
    for (let t = 0; t < walls.length; t += 9) if (segmentHitsTriangle(walls, t, p, q)) return true;
    return false;
  };

  let blocked = 0, completed = 0, wouldCross = 0, done = 0, tries = 0, worstOverlap = 0;
  while (done < 20 && tries++ < 2000) {
    // A start inside a random room, 1.4 m above the floor, with the sphere clear of the mesh.
    const room = bundle.rooms[Math.floor(rand() * bundle.rooms.length)];
    const [bx0, by0, bx1, by1] = [-8, -8, 10, 8];
    const xy = [bx0 + rand() * (bx1 - bx0), by0 + rand() * (by1 - by0)];
    if (!inside(room.polygon_m, xy)) continue;
    const [sx, sy, sz] = kit.floorToViewer([xy[0], xy[1], 1.4]);
    const start = { x: sx, y: sy, z: sz };
    if (collider.clearance(start) < collider.radius * 1.2) continue;

    const angle = rand() * 2 * Math.PI;
    const length = 3.5 * upm; // 3.5 m straight line
    const dir = { x: Math.cos(angle), z: Math.sin(angle) };
    const end = { x: start.x + dir.x * length, y: start.y, z: start.z + dir.z * length };
    if (crosses(start, end)) wouldCross++;

    // Walk it in frames: 0.1 m per frame, the last third at 0.4 m per frame (fast fly).
    const position = { ...start };
    const path = [{ ...position }];
    const frames = 35;
    for (let i = 1; i <= frames; i++) {
      const step = (i > frames * 0.66 ? 0.4 : 0.1) * upm;
      const target = { x: position.x + dir.x * step, y: position.y, z: position.z + dir.z * step };
      collider.move(position, target);
      path.push({ ...position });
    }
    for (let i = 1; i < path.length; i++) {
      if (crosses(path[i - 1], path[i])) {
        const q = path[i - 1], r = path[i];
        let info = "";
        for (let t = 0; t < walls.length; t += 9) if (segmentHitsTriangle(walls, t, q, r)) info += ` tri y ${[1, 4, 7].map((k) => ((walls[t + k] - collider.floorY) / upm).toFixed(2))} `;
        assert.fail(`move ${done}: step ${i} crosses a wall; from y ${((q.y - collider.floorY) / upm).toFixed(2)} to ${((r.y - collider.floorY) / upm).toFixed(2)} len ${(Math.hypot(r.x - q.x, r.z - q.z) / upm).toFixed(3)}${info}`);
      }
    }
    assert.ok(collider.clearance(position) >= collider.radius - 0.02 * upm, `move ${done}: ends inside a wall (${(collider.clearance(position) / upm).toFixed(3)} m of 0.1)`);
    worstOverlap = Math.max(worstOverlap, (collider.radius - collider.clearance(position)) / upm);

    const moved = Math.hypot(position.x - start.x, position.z - start.z) / upm;
    if (moved < 3.0) blocked++;
    else completed++;
    done++;
  }
  assert.equal(done, 20, "found 20 starts");
  assert.ok(wouldCross >= 3, `only ${wouldCross} of the lines would cross a wall without collision: the test is too weak`);
  assert.ok(blocked >= 3, `${blocked} moves were stopped or slowed by walls`);
  assert.ok(completed >= 3, `${completed} moves ran free: walls must not stop open space`);
  console.log(`  worst sphere overlap at the end of a move: ${(worstOverlap * 100).toFixed(1)} cm (gaps narrower than the sphere)`);
  console.log(`  20 moves: ${wouldCross} would cross a wall unconstrained, ${blocked} stopped short, ${completed} ran free`);

  // The closest-point routine against a plain triangle.
  const tri = Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1, 0);
  const out = { x: 0, y: 0, z: 0 };
  assert.ok(Math.abs(distanceToTriangle(tri, 0, 0.25, 0.25, 0.5, out) - 0.5) < 1e-9);
  assert.ok(Math.abs(distanceToTriangle(tri, 0, 2, 0, 0, out) - 1) < 1e-9);
});

// ── Furniture collision ─────────────────────────────────────────────────

test("the camera stops at low objects at 0.9 m and walks past them at 1.6 m (real mesh)", { skip: skip || !existsSync(`${BUNDLE_DIR}/${bundle?.mesh?.url}`) && "no mesh in the bundle" }, async () => {
  const buffer = readFileSync(`${BUNDLE_DIR}/${bundle.mesh.url}`);
  const gltf = await new GLTFLoader().parseAsync(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength), "");
  const matrix = viewerFromFloorOf(kitOf());
  const triangles = trianglesFromObject(gltf.scene, matrix);
  const collider = makeCollider(triangles, { viewerFromFloor: matrix });
  const upm = viewerUnitsPerMetre(matrix);
  const floorY = collider.floorY;
  const tris = collider.triangles;
  const yAt = (h) => floorY + h * upm;

  // Smallest distance from a sphere centre to any triangle of the body band at that camera height.
  const clearanceAt = (p) => {
    let best = Infinity;
    const out = { x: 0, y: 0, z: 0 };
    for (let t = 0; t < tris.length; t += 9) {
      const low = Math.min(tris[t + 1], tris[t + 4], tris[t + 7]);
      const high = Math.max(tris[t + 1], tris[t + 4], tris[t + 7]);
      if (high < floorY + 0.1 * upm || low > p.y + 0.3 * upm) continue;
      best = Math.min(best, distanceToTriangle(tris, t, p.x, p.y, p.z, out));
    }
    return best;
  };
  const walk = (start, dir, metres) => {
    const position = { ...start };
    for (let i = 0; i < metres * 10; i++) {
      collider.move(position, { x: position.x + dir.x * 0.1 * upm, y: position.y, z: position.z + dir.z * 0.1 * upm });
    }
    return position;
  };

  // Candidate objects: a near-vertical surface triangle whose top is below 1.2 m (furniture, not wall)
  // and that spans the 0.9 m height. The start is 0.4 m from its plane, facing it.
  const rand = seeded(7);
  const candidates = [];
  for (let t = 0; t < tris.length; t += 9) {
    const low = Math.min(tris[t + 1], tris[t + 4], tris[t + 7]);
    const high = Math.max(tris[t + 1], tris[t + 4], tris[t + 7]);
    if (low > yAt(0.9) || high < yAt(0.9) || high > yAt(1.2)) continue;
    const ux = tris[t + 3] - tris[t], uy = tris[t + 4] - tris[t + 1], uz = tris[t + 5] - tris[t + 2];
    const vx = tris[t + 6] - tris[t], vy = tris[t + 7] - tris[t + 1], vz = tris[t + 8] - tris[t + 2];
    const n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    const len = Math.hypot(...n);
    if (len < 1e-9 || Math.abs(n[1] / len) > 0.3) continue; // horizontal normal only
    const area = len / 2 / (upm * upm);
    if (area < 0.003) continue; // ignore slivers
    candidates.push({ t, n: n.map((c) => c / len), area });
  }
  assert.ok(candidates.length > 0, "the mesh has low objects with a horizontal normal");

  let result = null;
  for (let tries = 0; tries < 400 && !result; tries++) {
    const c = candidates[Math.floor(rand() * candidates.length)];
    const t = c.t;
    // Point on the triangle at 0.9 m height: its centroid, moved along the plane to that height is
    // not needed; use the centroid x/z and require the triangle's height range to cover 0.9 m.
    const cx = (tris[t] + tris[t + 3] + tris[t + 6]) / 3, cz = (tris[t + 2] + tris[t + 5] + tris[t + 8]) / 3;
    for (const sign of [1, -1]) {
      const h = Math.hypot(c.n[0], c.n[2]);
      const dir = { x: (-sign * c.n[0]) / h, z: (-sign * c.n[2]) / h };
      const start = { x: cx - dir.x * 0.4 * upm, y: yAt(0.9), z: cz - dir.z * 0.4 * upm };
      if (clearanceAt(start) < 0.39 * upm) continue; // 0.4 m from this triangle and clear of everything else
      const high = { ...start, y: yAt(1.6) };
      if (clearanceAt(high) < 0.3 * upm) continue;
      const lowEnd = walk(start, dir, 1.2);
      const highEnd = walk(high, dir, 1.2);
      const highMoved = Math.hypot(highEnd.x - high.x, highEnd.z - high.z) / upm;
      if (highMoved < 1.15) continue; // the 1.6 m camera must be free on this line
      result = { start, dir, lowEnd, highEnd, highMoved, area: c.area };
      break;
    }
  }
  assert.ok(result, "found an object that stops a 0.9 m camera and lets a 1.6 m camera pass");

  const lowMoved = Math.hypot(result.lowEnd.x - result.start.x, result.lowEnd.z - result.start.z) / upm;
  const lowClear = clearanceAt(result.lowEnd) / upm;
  const highClear = clearanceAt(result.highEnd) / upm;
  console.log(`  object triangle area ${result.area.toFixed(3)} m2; band triangles ${tris.length / 9} of ${triangles.length / 9}`);
  console.log(`  camera at 0.9 m: asked 1.2 m, moved ${lowMoved.toFixed(3)} m, closest band triangle ${lowClear.toFixed(3)} m`);
  console.log(`  camera at 1.6 m: asked 1.2 m, moved ${result.highMoved.toFixed(3)} m, closest band triangle ${highClear.toFixed(3)} m`);
  assert.ok(lowMoved < 1.0, `the 0.9 m camera was stopped (moved ${lowMoved.toFixed(3)} m of 1.2 m)`);
  assert.ok(lowClear >= 0.1 - 1e-3, `the 0.9 m camera stays at least 0.1 m (the sphere radius) from every band triangle (${lowClear.toFixed(3)} m)`);
  assert.ok(result.highMoved >= 1.15, "the 1.6 m camera walks past the spot");
});

// ── Floor and ceiling clamp ─────────────────────────────────────────────

test("the camera cannot rise above the mesh ceiling or sink below the mesh floor", { skip: skip || !existsSync(`${BUNDLE_DIR}/${bundle?.mesh?.url}`) && "no mesh in the bundle" }, async () => {
  const buffer = readFileSync(`${BUNDLE_DIR}/${bundle.mesh.url}`);
  const gltf = await new GLTFLoader().parseAsync(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength), "");
  const kit = kitOf();
  const matrix = viewerFromFloorOf(kit);
  const triangles = trianglesFromObject(gltf.scene, matrix);
  const collider = makeCollider(triangles, { viewerFromFloor: matrix });
  const upm = viewerUnitsPerMetre(matrix);
  const floorY = collider.floorY;

  // Independent check: a vertical line through (x, z), brute force over all triangles of the mesh.
  const surfacesAt = (x, y, z) => {
    let floor = -Infinity, ceiling = Infinity;
    for (let t = 0; t < triangles.length; t += 9) {
      const x0 = triangles[t], z0 = triangles[t + 2];
      const e1x = triangles[t + 3] - x0, e1z = triangles[t + 5] - z0, e2x = triangles[t + 6] - x0, e2z = triangles[t + 8] - z0;
      const det = e1x * e2z - e2x * e1z;
      if (Math.abs(det) < 1e-12) continue;
      const u = ((x - x0) * e2z - e2x * (z - z0)) / det, v = (e1x * (z - z0) - (x - x0) * e1z) / det;
      if (u < 0 || v < 0 || u + v > 1) continue;
      const h = triangles[t + 1] + u * (triangles[t + 4] - triangles[t + 1]) + v * (triangles[t + 7] - triangles[t + 1]);
      const e1 = [triangles[t + 3] - x0, triangles[t + 4] - triangles[t + 1], e1z], e2 = [triangles[t + 6] - x0, triangles[t + 7] - triangles[t + 1], e2z];
      const normalY = e1[2] * e2[0] - e1[0] * e2[2];
      const len = Math.hypot(e1[1] * e2[2] - e1[2] * e2[1], normalY, e1[0] * e2[1] - e1[1] * e2[0]);
      if (len < 1e-12 || Math.abs(normalY / len) < 0.5) continue;
      if (normalY > 0) { if (h <= y + 0.05 * upm && h > floor) floor = h; }
      else if (h >= y - 0.05 * upm && h < ceiling) ceiling = h;
    }
    return { floor, ceiling };
  };

  // Sample points 1.4 m up inside the rooms on a 0.5 m grid.
  const rand = seeded(11);
  const samples = [];
  for (const room of bundle.rooms) {
    for (let x = -8; x <= 10; x += 0.5) {
      for (let y = -8; y <= 8; y += 0.5) {
        if (inside(room.polygon_m, [x, y])) {
          const [vx, vy, vz] = kit.floorToViewer([x, y, 1.4]);
          samples.push({ x: vx, y: vy, z: vz });
        }
      }
    }
  }
  assert.ok(samples.length > 100, "enough samples inside the rooms");
  collider.lookups = 0;
  collider.noCeiling = 0;
  for (const p of samples) collider.heightLimits(p.x, p.y, p.z);
  const holes = collider.noCeiling;
  console.log(`  ceiling lookups with no mesh ceiling (fallback to the default cap): ${holes} of ${samples.length} (${((100 * holes) / samples.length).toFixed(1)}%)`);

  // Under a ceiling: ask for 10 m up. The camera must stop 0.15 m under the lowest ceiling.
  let underCeiling = null;
  for (let tries = 0; tries < 300 && !underCeiling; tries++) {
    const p = samples[Math.floor(rand() * samples.length)];
    if (collider.clearance(p) < collider.radius * 1.5) continue;
    const { ceiling, floor } = surfacesAt(p.x, p.y, p.z);
    if (!collider.heightLimits(p.x, p.y, p.z).hasCeiling) continue;
    if (ceiling < Infinity && ceiling - floorY < 4 * upm) underCeiling = { p, ceiling, floor };
  }
  assert.ok(underCeiling, "found a spot under a mesh ceiling");
  const up = { ...underCeiling.p };
  collider.move(up, { x: up.x, y: up.y + 10 * upm, z: up.z });
  console.log(`  under a ceiling at ${((underCeiling.ceiling - floorY) / upm).toFixed(2)} m: asked +10 m, camera stopped at ${((up.y - floorY) / upm).toFixed(2)} m`);
  const ceilingNow = surfacesAt(up.x, up.y, up.z).ceiling; // at the place the camera ended
  assert.ok(up.y <= Math.min(ceilingNow - 0.15 * upm, collider.maxY) + 1e-6, "the camera stays 0.15 m below the mesh ceiling");
  assert.ok(up.y > underCeiling.p.y, "the camera still rose up to the limit");

  // The floor: ask for 10 m down. The camera must stay 0.5 m above the highest floor under it.
  const down = { ...underCeiling.p };
  collider.move(down, { x: down.x, y: down.y - 10 * upm, z: down.z });
  const { floor } = surfacesAt(underCeiling.p.x, underCeiling.p.y, underCeiling.p.z);
  assert.ok(down.y >= floor + 0.5 * upm - 1e-6, "the camera stays 0.5 m above the mesh floor");
  console.log(`  floor at ${((floor - floorY) / upm).toFixed(2)} m: asked -10 m, camera stopped at ${((down.y - floorY) / upm).toFixed(2)} m`);

  // Over a hole: a spot with no mesh ceiling (hole or outside) falls back to the default cap (maxY);
  // a spot with no mesh floor falls back to minY.
  const outside = [];
  for (let x = -14; x <= 16; x += 0.5) {
    for (let y = -14; y <= 14; y += 0.5) {
      const [vx, vy, vz] = kit.floorToViewer([x, y, 1.4]);
      const l = collider.heightLimits(vx, vy, vz);
      if (!l.hasCeiling || !l.hasFloor) outside.push({ p: { x: vx, y: vy, z: vz }, l });
    }
  }
  assert.ok(outside.length > 0, "the plan has places without a mesh floor or ceiling");
  const noCeil = outside.find((o) => !o.l.hasCeiling);
  assert.ok(noCeil, "found a place with no mesh ceiling");
  const hole = { ...noCeil.p };
  collider.move(hole, { x: hole.x, y: hole.y + 10 * upm, z: hole.z });
  assert.ok(Math.abs(hole.y - collider.maxY) < 1e-6, "no ceiling: capped at the default maximum height");
  const noFloor = outside.find((o) => !o.l.hasFloor);
  if (noFloor) {
    const pit = { ...noFloor.p };
    collider.move(pit, { x: pit.x, y: pit.y - 10 * upm, z: pit.z });
    assert.ok(Math.abs(pit.y - collider.minY) < 1e-6, "no floor: limited by the default minimum height");
  }
  console.log(`  no mesh ceiling: camera capped at ${((hole.y - floorY) / upm).toFixed(2)} m (default cap ${((collider.maxY - floorY) / upm).toFixed(2)} m); no-floor places: ${outside.filter((o) => !o.l.hasFloor).length} of the ${outside.length} sampled without floor or ceiling`);
});
