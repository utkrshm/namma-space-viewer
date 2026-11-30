// Tests of the required per-scene pois.json (docs/ASSETS.md): every built scene has one, it is a
// tracked copy of the file under the source checkout's outputs/, the viewer's POIs come from it
// (src/poi/scene-pois.ts) with rooms from the bundle's outlines, and the scene check of
// tools/build_scene.py fails when it is missing. Real files from build/assets/.
//
//   npm run test:scenepois

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createNavKit } from "../src/nav/kit/navkit.js";
import { parsePoiFile, sceneBundle } from "../src/poi/scene-pois.ts";
import { searchPlaces } from "../src/poi/search.ts";

const ASSETS = new URL("../build/assets/", import.meta.url).pathname;
const REPO = new URL("..", import.meta.url).pathname;
const OUTPUTS = "/home/utkarsh/namma-space-iitb-vyas/outputs/";
const SCENES = ["house", "room"].filter((id) => existsSync(`${ASSETS}${id}/meta.json`));
const temps = [];
after(() => temps.forEach((t) => rmSync(t, { recursive: true, force: true })));

test("scenes are built", { skip: SCENES.length === 0 && "no build/assets/<scene>" }, () => assert.ok(SCENES.length));

const SOURCES = { "house": "spacegen/r2/wp6/new_home_r2/pois/pois.json", "room": "spacegen/r2/wp6/vyas_room_r2/pois/pois.json" };
// The copies under outputs/ keep the scenes' earlier ids as folder names.
const OUTPUT_COPY = { "house": "spacegen/r2/scene_pois/new-home-r2/pois.json", "room": "spacegen/r2/scene_pois/vyas-room-r2/pois.json" };

for (const scene of SCENES) {
  const read = (name) => JSON.parse(readFileSync(`${ASSETS}${scene}/${name}`, "utf8"));

  test(`${scene}: pois.json is the copy under outputs/ (tracked in build/assets), made from the pipeline's POI file`, () => {
    const path = `${ASSETS}${scene}/pois.json`;
    assert.ok(!lstatSync(path).isSymbolicLink(), "a real file, tracked with the page");
    const copy = OUTPUTS + OUTPUT_COPY[scene];
    if (existsSync(copy)) assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).pois.map((p) => p.id), JSON.parse(readFileSync(copy, "utf8")).pois.map((p) => p.id), "same POIs as the outputs/ copy");
    const file = parsePoiFile(readFileSync(path, "utf8"));
    const pipeline = JSON.parse(readFileSync(OUTPUTS + SOURCES[scene], "utf8"));
    const pipelineIds = pipeline.pois.map((p) => p.id);
    assert.deepEqual(file.pois.filter((p) => !p.id.startsWith("manual-")).map((p) => p.id), pipelineIds, "same POIs as the pipeline file");
    assert.ok(file.pois.every((p) => p.thumbnail === null || existsSync(`${ASSETS}${scene}/${p.thumbnail}`)), "every picture is served");
  });

  test(`${scene}: the viewer's POIs come from pois.json, rooms from the bundle's outlines`, () => {
    const bundle = read("nav_bundle.json");
    const meta = read("meta.json");
    const file = parsePoiFile(readFileSync(`${ASSETS}${scene}/pois.json`, "utf8"));
    const merged = sceneBundle(bundle, file);
    const kit = createNavKit(merged, { viewerFromWorld: meta.viewer_from_world });

    assert.deepEqual(merged.pois.map((p) => p.id), file.pois.map((p) => p.id));
    const roomIds = new Set(bundle.rooms.map((r) => r.id));
    assert.ok(merged.pois.every((p) => p.room === null || roomIds.has(p.room)), "rooms are the bundle's (Room A, ...)");
    // The bundle was built from the same pipeline file: each of its POIs still in pois.json lands in
    // the same room there. (pois.json is edited live in R2: places can be removed or added.)
    const bundleRoom = new Map(bundle.pois.map((p) => [p.id, p.room]));
    const shared = merged.pois.filter((p) => bundleRoom.has(p.id));
    const same = shared.filter((p) => bundleRoom.get(p.id) === p.room).length;
    assert.ok(shared.length > 0, "pois.json shares POIs with the bundle");
    assert.equal(same, shared.length, `${same}/${shared.length} shared POIs in the same room as in the bundle`);
    for (const room of merged.rooms) assert.deepEqual(room.pois.sort(), merged.pois.filter((p) => p.room === room.id).map((p) => p.id).sort());
    const first = file.pois[0];
    assert.ok(searchPlaces(kit, first.label, 5).some((h) => h.id === first.id), `search finds "${first.label}"`);
    assert.ok(kit.flyTo(first.id), "fly-to works on a file POI");
  });
}

test("the scene check fails when a scene has no pois.json, and passes with it", { skip: SCENES.length === 0 }, () => {
  const assets = mkdtempSync(join(tmpdir(), "gausswalk-assets-"));
  temps.push(assets);
  const scene = SCENES[0];
  cpSync(`${ASSETS}${scene}`, `${assets}/${scene}`, { recursive: true, dereference: false, verbatimSymlinks: true });
  const check = () => spawnSync("uv", ["run", "python", "-m", "tools.build_scene", "--config", "tools/scenes_r2.toml", "--check", "--assets", assets, scene], { cwd: REPO, encoding: "utf8" });

  let run = check();
  assert.equal(run.status, 0, run.stdout + run.stderr);
  rmSync(`${assets}/${scene}/pois.json`);
  run = check();
  assert.equal(run.status, 1, "missing pois.json fails the check");
  assert.match(run.stdout, /pois\.json is missing/);
  writeFileSync(`${assets}/${scene}/pois.json`, JSON.stringify({ version: 1, rooms: [] }));
  run = check();
  assert.equal(run.status, 1, "a pois.json without a pois list fails");
  assert.match(run.stdout, /no `pois` list/);
});
