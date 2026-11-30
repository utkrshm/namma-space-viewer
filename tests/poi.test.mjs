// Tests of the POI logic (src/poi/model.ts, io.ts) on the real navigation bundles that spacegen
// exported: data model, merge of backend POIs with manual edits, JSON export/import round trip,
// search ranking. No mocks: the bundles and the nav kit are the real ones.
//
//   npm run test:poi
//
// Bundles are read from build/assets/<scene>/nav_bundle.json and from spacegen's
// outputs/spacegen/r2/viewer_kit/<run>/nav_bundle.json (set POI_BUNDLES to a folder of such
// run folders to use another place). A bundle that is not there is skipped and reported.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { searchPlaces } from "../src/poi/search.ts";
import { createNavKit } from "../src/nav/kit/navkit.js";
import { exportEdits, importEdits, loadEdits, manualLayer, saveEdits } from "../src/poi/io.ts";
import {
  addPoi,
  applyEdits,
  deletePoi,
  editCount,
  emptyEdits,
  makeId,
  mergedKit,
  movePoi,
  renamePoi,
  resetPoi,
  stateOf,
} from "../src/poi/model.ts";

const OUTPUTS = process.env.POI_BUNDLES ?? new URL("../../../namma-space-iitb-vyas/outputs/spacegen/r2/viewer_kit/", import.meta.url).pathname;
const RUNS = ["vyas_room_r2", "new_home_r2", "room_m_block_v4"];
const REAL_POIS = new URL("../../../namma-space-iitb-vyas/outputs/spacegen/r2/wp6/vyas_room_r2/pois/pois.json", import.meta.url).pathname;

const bundles = RUNS.filter((run) => existsSync(`${OUTPUTS}${run}/nav_bundle.json`)).map((run) => ({
  run,
  bundle: JSON.parse(readFileSync(`${OUTPUTS}${run}/nav_bundle.json`, "utf8")),
}));

test("real nav bundles are available", { skip: bundles.length === 0 && "no nav_bundle.json found" }, () => {
  assert.ok(bundles.length > 0);
});

const json = (value) => JSON.stringify(value);
/** A floor point on a walkable cell inside the first room, away from every POI. */
function freeSpot(kit) {
  const room = kit.rooms[0];
  for (const [x, y] of room.polygon_m) {
    const spot = kit.nearestWalkable([room.centre_m[0] * 0.5 + x * 0.5, room.centre_m[1] * 0.5 + y * 0.5], 1);
    if (spot) return [...spot.xy, 0];
  }
  return [...room.centre_m, 0];
}

for (const { run, bundle } of bundles) {
  const options = { viewerFromWorld: bundle.transforms.viewer_from_world };
  const base = createNavKit(bundle, options);
  const scene = run;
  const first = base.pois[0];

  test(`${run}: makeId follows the backend rule`, () => {
    assert.equal(makeId("bed", 2.32, 1.36), "bed-x+5y+3");
    assert.equal(makeId("manual-x", -0.3, -2.6), "manual-x-x-1y-5");
    // Every backend id of the bundle that has a slug and a position in its name matches its centre.
    for (const poi of base.pois.filter((p) => p.kind === "object")) {
      const slug = poi.id.replace(/-x[+-]\d+y[+-]\d+b*$/, "");
      assert.ok(poi.id.startsWith(makeId(slug, poi.centre_m[0], poi.centre_m[1])), poi.id);
    }
  });

  test(`${run}: adding a POI gives a full record in the backend's manual shape`, () => {
    const spot = freeSpot(base);
    const { edits, poi } = addPoi(emptyEdits(scene), base, "Study Desk!", spot);
    assert.match(poi.id, /^manual-study-desk-x[+-]\d+y[+-]\d+$/);
    assert.equal(poi.kind, "manual");
    assert.equal(poi.label, "Study Desk!");
    assert.equal(poi.confidence, 1);
    assert.equal(edits.added.length, 1);
    assert.equal(stateOf(edits, poi.id), "added");
    // Same fields as a backend POI, none invented.
    for (const key of Object.keys(first)) assert.ok(key in poi, `missing ${key}`);
    assert.deepEqual(poi.centre_m.slice(0, 2), [Math.round(spot[0] * 1000) / 1000, Math.round(spot[1] * 1000) / 1000]);
    // Its room is the room that contains the point, and its standing point is walkable.
    assert.equal(poi.room, base.roomAt([spot[0], spot[1]])?.id ?? null);
    assert.ok(poi.standing_point && base.isWalkable(poi.standing_point.xy_m));
    assert.throws(() => addPoi(emptyEdits(scene), base, "   ", spot), /name/);
  });

  test(`${run}: two POIs at the same spot and name get different ids`, () => {
    const spot = freeSpot(base);
    const one = addPoi(emptyEdits(scene), base, "Lamp", spot);
    const two = addPoi(one.edits, base, "Lamp", spot);
    assert.notEqual(one.poi.id, two.poi.id);
    assert.equal(new Set(applyEdits(bundle, two.edits).pois.map((p) => p.id)).size, bundle.pois.length + 2);
  });

  test(`${run}: merging never changes the backend bundle`, () => {
    const before = json(bundle);
    let edits = renamePoi(emptyEdits(scene), first.id, "Renamed");
    edits = movePoi(edits, base, base.pois[1].id, freeSpot(base));
    edits = deletePoi(edits, base.pois[2].id);
    edits = addPoi(edits, base, "Added", freeSpot(base)).edits;
    applyEdits(bundle, edits);
    assert.equal(json(bundle), before);
  });

  test(`${run}: rename keeps the id, keeps the old name as an alias and is found under both`, () => {
    const edits = renamePoi(emptyEdits(scene), first.id, "Zebra Statue");
    const merged = mergedKit(bundle, edits, options);
    const poi = merged.get(first.id);
    assert.equal(poi.label, "Zebra Statue");
    assert.ok(poi.aliases.includes(first.label));
    assert.equal(stateOf(edits, first.id), "edited");
    assert.equal(searchPlaces(merged, "zebra statue", 3)[0].id, first.id);
    assert.ok(searchPlaces(merged, first.label, 8).some((hit) => hit.id === first.id));
    assert.equal(base.get(first.id).label, first.label);
  });

  test(`${run}: move recomputes room, box and standing point and drops the stale photo`, () => {
    const target = base.pois[base.pois.length - 1];
    const spot = freeSpot(base);
    const merged = mergedKit(bundle, movePoi(emptyEdits(scene), base, target.id, spot), options);
    const moved = merged.get(target.id);
    assert.equal(moved.id, target.id);
    assert.deepEqual(moved.centre_m.slice(0, 2), [Math.round(spot[0] * 1000) / 1000, Math.round(spot[1] * 1000) / 1000]);
    assert.equal(moved.room, base.roomAt([spot[0], spot[1]])?.id ?? null);
    assert.equal(moved.thumbnail, null);
    assert.equal(moved.view, null);
    assert.equal(moved.label, target.label);
    // The room lists follow the move.
    for (const room of merged.rooms) assert.equal(room.pois.includes(target.id), room.id === moved.room);
  });

  test(`${run}: delete removes a backend POI from the merge and search; reset brings it back`, () => {
    const gone = base.pois[2];
    const edits = deletePoi(emptyEdits(scene), gone.id);
    const merged = mergedKit(bundle, edits, options);
    assert.equal(merged.get(gone.id), null);
    assert.equal(merged.pois.length, base.pois.length - 1);
    assert.ok(!searchPlaces(merged, gone.label, 20).some((hit) => hit.id === gone.id));
    assert.deepEqual(resetPoi(edits, gone.id).deleted, []);
    assert.equal(json(applyEdits(bundle, resetPoi(edits, gone.id)).pois), json(bundle.pois));
  });

  test(`${run}: deleting or renaming an added POI changes it in place`, () => {
    const { edits, poi } = addPoi(emptyEdits(scene), base, "Temp", freeSpot(base));
    const renamed = renamePoi(edits, poi.id, "Final");
    assert.equal(renamed.added[0].label, "Final");
    assert.equal(Object.keys(renamed.changed).length, 0);
    assert.equal(deletePoi(renamed, poi.id).added.length, 0);
    assert.equal(deletePoi(renamed, poi.id).deleted.length, 0);
  });

  test(`${run}: export then import gives the same merged POIs`, () => {
    let edits = renamePoi(emptyEdits(scene), first.id, "Zebra Statue");
    edits = movePoi(edits, base, base.pois[1].id, freeSpot(base));
    edits = deletePoi(edits, base.pois[2].id);
    edits = addPoi(edits, base, "Water filter", freeSpot(base)).edits;

    const text = JSON.stringify(exportEdits(bundle, edits));
    const back = importEdits(base, scene, text);
    assert.equal(json(applyEdits(bundle, back).pois), json(applyEdits(bundle, edits).pois));
    // And a second export is identical to the first.
    assert.equal(JSON.stringify(exportEdits(bundle, back)), text);
  });

  test(`${run}: export has the backend's pois.json keys and a usable manual layer`, () => {
    const spot = freeSpot(base);
    let edits = renamePoi(emptyEdits(scene), first.id, "Zebra Statue");
    edits = movePoi(edits, base, base.pois[1].id, spot);
    edits = deletePoi(edits, base.pois[2].id);
    edits = addPoi(edits, base, "Water filter", spot).edits;
    const out = exportEdits(bundle, edits);

    for (const key of ["version", "pois", "rooms", "search", "manual"]) assert.ok(key in out, key);
    assert.equal(out.manual.version, 1);
    assert.deepEqual(Object.keys(out.manual).sort(), ["add", "delete", "rename", "rooms", "version"]);
    assert.deepEqual(out.manual.rename, [{ id: first.id, label: "Zebra Statue" }]);
    // The moved POI is a delete plus an add with its own name; the deleted one is a delete.
    assert.deepEqual([...out.manual.delete].sort(), [base.pois[1].id, base.pois[2].id].sort());
    assert.deepEqual(out.manual.add.map((a) => a.label).sort(), [base.pois[1].label, "Water filter"].sort());
    for (const add of out.manual.add) assert.equal(add.xy.length, 2);
    assert.equal(out.pois.length, base.pois.length);
    assert.equal(editCount(edits), 4);
  });

  test(`${run}: a bare pois_manual.json imports as edits`, () => {
    const layer = { version: 1, rename: [{ id: first.id, label: "Zebra Statue" }], delete: [base.pois[2].id], add: [{ label: "Kettle", xy: freeSpot(base).slice(0, 2) }], rooms: [] };
    const edits = importEdits(base, scene, JSON.stringify(layer));
    const merged = mergedKit(bundle, edits, options);
    assert.equal(merged.get(first.id).label, "Zebra Statue");
    assert.equal(merged.get(base.pois[2].id), null);
    assert.equal(searchPlaces(merged, "kettle", 1)[0].label, "Kettle");
    assert.equal(json(manualLayer(bundle, edits).delete), json(layer.delete));
  });

  test(`${run}: search finds each POI by its own label, by an alias and by room`, () => {
    for (const poi of base.pois) {
      const hits = searchPlaces(base, poi.label, 10);
      assert.ok(hits.some((hit) => hit.id === poi.id), `${poi.label} not found by its label`);
      // Nothing outranks a POI with exactly this label.
      const sameLabel = base.pois.filter((p) => p.label === poi.label).map((p) => p.id);
      assert.ok(sameLabel.includes(hits[0].id), `${poi.label}: top hit is ${hits[0].label}`);
    }
    const withAlias = base.pois.find((p) => p.aliases.length && !base.pois.some((o) => o !== p && o.label === p.aliases[0]));
    if (withAlias) assert.ok(searchPlaces(base, withAlias.aliases[0], 10).some((h) => h.id === withAlias.id));
    const roomed = base.pois.find((p) => p.room);
    const room = base.rooms.find((r) => r.id === roomed.room);
    assert.ok(searchPlaces(base, `${roomed.label} in ${room.label}`, 10).some((h) => h.id === roomed.id));
  });

  test(`${run}: a new POI ranks first for its own name and is limited to its words`, () => {
    const { edits, poi } = addPoi(emptyEdits(scene), base, "Quokka Sculpture", freeSpot(base));
    const merged = mergedKit(bundle, edits, options);
    const hits = searchPlaces(merged, "quokka sculpture", 5);
    assert.equal(hits[0].id, poi.id);
    assert.equal(searchPlaces(merged, "sculpture", 5)[0].id, poi.id);
    assert.equal(searchPlaces(merged, "quokka zzz", 5)[0].id, poi.id);
    assert.deepEqual(searchPlaces(merged, "zzzxx", 5), []);
  });

  test(`${run}: edits survive the localStorage round trip`, () => {
    const store = new Map();
    const memory = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
    let edits = renamePoi(emptyEdits(scene), first.id, "Zebra Statue");
    edits = addPoi(edits, base, "Water filter", freeSpot(base)).edits;
    saveEdits(memory, edits);
    assert.equal(json(loadEdits(memory, scene)), json(edits));
    assert.equal(json(loadEdits(memory, "other-scene")), json(emptyEdits("other-scene")));
    saveEdits(memory, emptyEdits(scene));
    assert.equal(store.size, 0);
    store.set("gausswalk.poi-edits.v1." + scene, "{not json");
    assert.equal(json(loadEdits(memory, scene)), json(emptyEdits(scene)));
  });

  test(`${run}: import rejects a file of another scene and files that are not POI data`, () => {
    assert.throws(() => importEdits(base, scene, JSON.stringify({ scene: "elsewhere", pois: [] })), /elsewhere/);
    assert.throws(() => importEdits(base, scene, JSON.stringify({ hello: 1 })), /Not a POI file/);
    assert.throws(() => importEdits(base, scene, "nope"));
  });
}

test("exported keys cover the backend's pois.json", { skip: !existsSync(REAL_POIS) && "wp6 pois.json missing" }, () => {
  const real = JSON.parse(readFileSync(REAL_POIS, "utf8"));
  const bundle = bundles.find((b) => b.run === "vyas_room_r2")?.bundle;
  assert.ok(bundle, "vyas_room_r2 bundle needed");
  const out = exportEdits(bundle, emptyEdits("vyas-room-r2"));
  for (const key of ["version", "pois", "rooms", "search", "manual"]) assert.ok(key in real && key in out, key);
  // Every POI field of the bundle is a field of the backend's own record.
  for (const key of Object.keys(out.pois[0])) assert.ok(key in real.pois[0], `invented field ${key}`);
  assert.deepEqual(out.manual, { version: 1, rename: [], delete: [], add: [], rooms: [] });
});
