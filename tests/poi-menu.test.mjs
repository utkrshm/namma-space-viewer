// Tests of what the POI click menu does to the edits: rename, remove, and the round trip through
// the browser storage and the JSON export/import. Real bundles from build/assets/<scene>/.
//
//   npm run test:poimenu

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { createNavKit } from "../src/nav/kit/navkit.js";
import { exportEdits, importEdits, loadEdits, saveEdits } from "../src/poi/io.ts";
import { addPoi, deletePoi, editCount, emptyEdits, mergedKit, renamePoi, stateOf } from "../src/poi/model.ts";

/** In-memory Storage with the same interface as localStorage (Node has none). */
class MemoryStorage {
  #items = new Map();
  getItem(key) { return this.#items.has(key) ? this.#items.get(key) : null; }
  setItem(key, value) { this.#items.set(key, String(value)); }
  removeItem(key) { this.#items.delete(key); }
}

const SCENES = ["vyas-room-r2", "new-home-r2"].filter((id) => existsSync(new URL(`../build/assets/${id}/nav_bundle.json`, import.meta.url)));
test("scene bundles are available", { skip: SCENES.length === 0 && "no build/assets/<scene>/nav_bundle.json" }, () => assert.ok(SCENES.length));

for (const scene of SCENES) {
  const read = (name) => JSON.parse(readFileSync(new URL(`../build/assets/${scene}/${name}`, import.meta.url), "utf8"));
  const bundle = read("nav_bundle.json");
  const options = { viewerFromWorld: read("meta.json").viewer_from_world };
  const base = createNavKit(bundle, options);
  const target = base.pois[0];

  test(`${scene}: rename keeps the id and position, and survives storage`, () => {
    const edits = renamePoi(emptyEdits(scene), target.id, "My new name");
    const kit = mergedKit(bundle, edits, options);
    const renamed = kit.pois.find((p) => p.id === target.id);
    assert.equal(renamed.label, "My new name");
    assert.deepEqual(renamed.centre_m, target.centre_m);
    assert.equal(stateOf(edits, target.id), "edited");

    const store = new MemoryStorage();
    saveEdits(store, edits);
    const back = loadEdits(store, scene);
    assert.deepEqual(back, edits);
    assert.equal(mergedKit(bundle, back, options).pois.find((p) => p.id === target.id).label, "My new name");
  });

  test(`${scene}: remove hides a pipeline POI, restores from storage and export/import`, () => {
    const edits = deletePoi(emptyEdits(scene), target.id);
    assert.equal(mergedKit(bundle, edits, options).pois.some((p) => p.id === target.id), false);
    assert.equal(mergedKit(bundle, edits, options).pois.length, base.pois.length - 1);

    const store = new MemoryStorage();
    saveEdits(store, edits);
    const back = loadEdits(store, scene);
    assert.deepEqual(back.deleted, [target.id]);

    const exported = JSON.stringify(exportEdits(bundle, edits));
    const imported = importEdits(base, scene, exported);
    assert.equal(mergedKit(bundle, imported, options).pois.some((p) => p.id === target.id), false);
    assert.equal(mergedKit(bundle, imported, options).pois.length, base.pois.length - 1);
  });

  test(`${scene}: removing a POI that was added drops it instead of listing it as deleted`, () => {
    const room = base.rooms[0];
    const { edits, poi } = addPoi(emptyEdits(scene), base, "Temp", [...room.centre_m, 0]);
    const removed = deletePoi(edits, poi.id);
    assert.equal(removed.added.length, 0);
    assert.equal(removed.deleted.includes(poi.id), false);
    assert.equal(editCount(removed), 0);
  });

  test(`${scene}: renaming after a remove and a reload keeps both edits`, () => {
    const other = base.pois[1];
    let edits = deletePoi(emptyEdits(scene), target.id);
    edits = renamePoi(edits, other.id, "Renamed too");
    const store = new MemoryStorage();
    saveEdits(store, edits);
    const kit = mergedKit(bundle, loadEdits(store, scene), options);
    assert.equal(kit.pois.some((p) => p.id === target.id), false);
    assert.equal(kit.pois.find((p) => p.id === other.id).label, "Renamed too");
    // Undoing everything empties the storage entry.
    saveEdits(store, emptyEdits(scene));
    assert.equal(store.getItem(`gausswalk.poi-edits.v1.${scene}`), null);
  });
}
