// Checks of the navigation data of every built scene (build/assets/<id>/nav_bundle.json) with
// the real kit: standing points and routes stay on walkable cells, the bundle sits in the
// splat's frame, search finds what it should, manual edits apply.
//
//   npm run test:nav          (needs the scenes built first, see README "Build the scene assets")
//
// Scenes without a built bundle are skipped and reported, not faked.

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { applyEdits, emptyEdits, parseEdits, serialiseEdits } from "../src/nav/edits.ts";
import { createNavKit } from "../src/nav/kit/navkit.js";

const ASSETS = new URL("../build/assets/", import.meta.url).pathname;
const scenes = existsSync(ASSETS)
  ? readdirSync(ASSETS).filter((id) => existsSync(`${ASSETS}${id}/nav_bundle.json`) && existsSync(`${ASSETS}${id}/meta.json`))
  : [];

const read = (id, file) => JSON.parse(readFileSync(`${ASSETS}${id}/${file}`, "utf8"));

function loadKit(id) {
  const meta = read(id, "meta.json");
  const options = { viewerFromWorld: meta.viewer_from_world };
  return { meta, options, kit: createNavKit(read(id, "nav_bundle.json"), options), poses: read(id, "poses.json").frames };
}

/** Sample points along a floor polyline every half cell. */
function* samples(kit, polyline) {
  const step = kit.grid.cell / 2;
  for (let i = 1; i < polyline.length; i++) {
    const [ax, ay] = polyline[i - 1];
    const [bx, by] = polyline[i];
    const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / step));
    for (let k = 0; k <= n; k++) yield [ax + ((bx - ax) * k) / n, ay + ((by - ay) * k) / n];
  }
}

test("at least one scene has a navigation bundle", { skip: scenes.length === 0 && "no built scenes with nav_bundle.json" }, () => {
  assert.ok(scenes.length > 0);
});

for (const id of scenes) {
  // A scene may have no POIs on purpose (detect_pois = false, e.g. corridor): POI checks do not apply.
  const noPois = loadKit(id).kit.pois.length === 0 && "no POIs in this scene";
  test(`${id}: bundle uses the scene's own viewer matrix`, () => {
    const { kit } = loadKit(id);
    assert.equal(kit.exactViewerSpace, true);
  });

  test(`${id}: every POI standing point is on a walkable cell`, { skip: noPois }, () => {
    const { kit } = loadKit(id);
    const withStand = kit.pois.filter((poi) => poi.standing_point);
    assert.ok(withStand.length > 0, "no POI has a standing point");
    for (const poi of withStand) assert.ok(kit.isWalkable(poi.standing_point.xy_m), `${poi.id} stands on a blocked cell`);
  });

  test(`${id}: capture cameras sit at eye height on the grid's camera path`, () => {
    const { kit, poses } = loadKit(id);
    const path = kit.bundle.camera_path_xy_m;
    for (const pose of poses.filter((_, i) => i % 15 === 0)) {
      const [x, y, z] = kit.viewerToFloor(pose.p);
      assert.ok(Math.abs(z - 1.5) < 0.3, `camera height ${z.toFixed(2)} m at t=${pose.t}`);
      const nearest = Math.min(...path.map(([px, py]) => Math.hypot(px - x, py - y)));
      assert.ok(nearest < 0.8, `camera ${nearest.toFixed(2)} m from the camera path at t=${pose.t}`);
    }
  });

  test(`${id}: a route exists from the start pose and never crosses a blocked cell`, { skip: noPois }, () => {
    const { kit, poses } = loadKit(id);
    const start = { viewer: poses[0].p };
    let found = 0;
    for (const poi of kit.pois.filter((p) => p.standing_point)) {
      const route = kit.route(start, poi);
      if (!route.found) continue;
      found += 1;
      for (const point of samples(kit, route.polyline)) assert.ok(kit.isWalkable(point), `${poi.id}: route crosses a blocked cell at ${point}`);
      assert.ok(route.length_m >= Math.hypot(...route.polyline.at(-1).map((v, i) => v - route.polyline[0][i])) - 1e-6);
    }
    assert.ok(found > 0, "no POI is reachable from the start pose");
  });

  test(`${id}: routes between POIs stay on walkable cells, and the smoothed walk too`, { skip: noPois }, () => {
    const { kit } = loadKit(id);
    const pois = kit.pois.filter((p) => p.standing_point);
    let seed = 7;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (let n = 0; n < 40; n++) {
      const a = pois[Math.floor(random() * pois.length)];
      const b = pois[Math.floor(random() * pois.length)];
      const route = kit.route(a, b);
      if (!route.found) continue;
      for (const point of samples(kit, route.polyline)) assert.ok(kit.isWalkable(point), `${a.id} -> ${b.id} crosses a blocked cell`);
      const walk = kit.walk(route);
      for (let t = 0; t <= walk.duration_s; t += 0.25) assert.ok(kit.isWalkable(walk.at(t).xy), `${a.id} -> ${b.id}: walk leaves the floor at t=${t}`);
      assert.ok(Math.abs(walk.at(0).position[1] - kit.eyeHeight()) < 1e-6, "walk is not at eye height");
    }
  });

  test(`${id}: walk-mode collision never enters a blocked cell`, () => {
    const { kit, poses } = loadKit(id);
    let position = kit.clampMoveViewer(poses[0].p, poses[0].p).position;
    let seed = 3;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (let n = 0; n < 2000; n++) {
      const heading = random() * 2 * Math.PI;
      const target = [position[0] + Math.cos(heading) * 0.05, position[1], position[2] + Math.sin(heading) * 0.05];
      position = kit.clampMoveViewer(position, target).position;
      assert.ok(kit.isWalkable(kit.floorFromViewerPoint(position)), `step ${n} left the floor`);
    }
  });

  test(`${id}: every POI is found by its own name`, { skip: noPois }, () => {
    const { kit } = loadKit(id);
    for (const poi of kit.pois) {
      const hits = kit.search(poi.label, 5);
      assert.ok(hits.some((hit) => hit.id === poi.id || hit.label === poi.label), `"${poi.label}" not found`);
    }
  });

  test(`${id}: renaming and adding a place makes them searchable and routable`, { skip: noPois }, () => {
    const { kit, options } = loadKit(id);
    const poi = kit.pois.find((p) => p.standing_point);
    const edits = emptyEdits();
    edits.rename.push({ id: poi.id, label: "Meeting Room A" });
    const spot = kit.pois.filter((p) => p.standing_point)[1].standing_point.xy_m;
    edits.add.push({ label: "Reception desk", xy: spot });
    const { kit: edited, unmatched } = applyEdits(kit, edits, options);
    assert.deepEqual(unmatched, []);
    assert.equal(edited.search("meeting room a", 3)[0].id, poi.id);
    const added = edited.search("reception", 3)[0];
    assert.equal(added.item.kind, "manual");
    assert.ok(edited.route(spot, added.item).found || added.item.standing_point === null);
    assert.equal(kit.search("reception desk", 1).filter((hit) => hit.label === "Reception desk").length, 0, "base kit changed");
  });
}

test("manual edits round-trip through the pois_manual.json schema", () => {
  const edits = emptyEdits();
  edits.rename.push({ id: "bed-x+3y-5", label: "Master bed", aliases: ["my bed"] });
  edits.delete.push("lamp-x+1y+2");
  edits.add.push({ label: "Reception", xy: [1, 2.5], category: "venue" });
  edits.rooms.push({ id: "room-x+1y+1", label: "Meeting Room A" });
  assert.deepEqual(parseEdits(serialiseEdits(edits)), edits);
  assert.throws(() => parseEdits('{"rename":[{"label":"x"}]}'), /rename/);
  assert.throws(() => parseEdits('{"surprise":1}'), /unknown keys/);
  assert.throws(() => parseEdits('{"add":[{"label":"x","xy":[1]}]}'), /xy/);
});
