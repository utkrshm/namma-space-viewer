// Tests of adding POIs to a scene's pois.json (server/pois-api.ts) and of reading the file back
// the way the viewer does (src/poi/layer.ts: importEdits over the nav bundle). Real bundles from
// build/assets/<scene>/; the scene folder is copied into a temporary folder, so the real
// build/assets is never written. The HTTP part runs the real middleware in a real Node server.
//
//   npm run test:poifile

import assert from "node:assert/strict";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createNavKit } from "../src/nav/kit/navkit.js";
import { importEdits } from "../src/poi/io.ts";
import { addPoi, applyEdits, emptyEdits, searchDocument } from "../src/poi/model.ts";
import { searchPlaces } from "../src/poi/search.ts";
import { addPoiToFile, poisApi, removePoiFromFile } from "../server/pois-api.ts";

const SCENES = ["vyas-room-r2", "new-home-r2"].filter((id) => existsSync(new URL(`../build/assets/${id}/nav_bundle.json`, import.meta.url)));
test("scene bundles are available", { skip: SCENES.length === 0 && "no build/assets/<scene>/nav_bundle.json" }, () => assert.ok(SCENES.length));

const roots = [];
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

/** A temporary asset root with a copy of the scene's bundle and meta. */
function tempScene(scene) {
  const root = mkdtempSync(join(tmpdir(), "gausswalk-pois-"));
  roots.push(root);
  mkdirSync(join(root, scene));
  for (const name of ["nav_bundle.json", "meta.json"]) copyFileSync(new URL(`../build/assets/${scene}/${name}`, import.meta.url), join(root, scene, name));
  return root;
}

// A real JPEG: the first pipeline thumbnail of the scene.
function realJpeg(scene, bundle) {
  const path = new URL(`../build/assets/${scene}/${bundle.pois.find((p) => p.thumbnail).thumbnail}`, import.meta.url);
  return `data:image/jpeg;base64,${readFileSync(path).toString("base64")}`;
}

for (const scene of SCENES) {
  const read = (root, name) => JSON.parse(readFileSync(join(root, scene, name), "utf8"));
  const bundle = JSON.parse(readFileSync(new URL(`../build/assets/${scene}/nav_bundle.json`, import.meta.url), "utf8"));
  const options = { viewerFromWorld: JSON.parse(readFileSync(new URL(`../build/assets/${scene}/meta.json`, import.meta.url), "utf8")).viewer_from_world };
  const kit = createNavKit(bundle, options);
  const spot = bundle.pois[0].centre_m;
  const newPoi = (label, edits = emptyEdits(scene), base = kit) => addPoi(edits, base, label, [spot[0] + 0.3, spot[1] - 0.2, 0]).poi;

  test(`${scene}: the first add creates pois.json from the bundle and appends the POI`, () => {
    const root = tempScene(scene);
    const poi = newPoi("Study lamp");
    const { poi: stored, file } = addPoiToFile(root, scene, { poi, search_doc: searchDocument(poi, kit.rooms), thumbnail: realJpeg(scene, bundle) });

    assert.equal(file, `${scene}/pois.json`);
    const data = read(root, "pois.json");
    assert.deepEqual(Object.keys(data).slice(0, 8), ["version", "exported_by", "scene", "frame", "pois", "rooms", "search", "manual"]);
    assert.equal(data.scene, scene);
    assert.equal(data.pois.length, bundle.pois.length + 1, "every pipeline POI is kept and the new one added");
    const saved = data.pois.at(-1);
    assert.equal(saved.id, poi.id);
    assert.equal(saved.label, "Study lamp");
    assert.equal(saved.kind, "manual");
    assert.deepEqual(saved.centre_m, poi.centre_m, "floor frame position kept as sent");
    assert.equal(saved.thumbnail, `pois_thumbs/${poi.id}.jpg`);
    assert.equal(stored.thumbnail, saved.thumbnail);
    const jpeg = readFileSync(join(root, scene, saved.thumbnail));
    assert.equal(jpeg[0], 0xff, "picture is a JPEG");
    assert.equal(jpeg[1], 0xd8);
    assert.ok(data.search.docs.some((d) => d.id === poi.id), "search document added");
    assert.deepEqual(data.manual.add.map((a) => a.label), ["Study lamp"], "manual layer for the backend");
    assert.deepEqual(data.manual.add[0].xy, [poi.centre_m[0], poi.centre_m[1]]);
  });

  test(`${scene}: the viewer reads pois.json back and finds the added POI`, () => {
    const root = tempScene(scene);
    const poi = newPoi("Reading corner");
    addPoiToFile(root, scene, { poi, search_doc: searchDocument(poi, kit.rooms) });

    // As PoiLayer.loadBase does: the file's POIs over the pipeline bundle.
    const merged = applyEdits(bundle, importEdits(kit, scene, readFileSync(join(root, scene, "pois.json"), "utf8")));
    const base = createNavKit(merged, options);
    assert.equal(base.pois.length, bundle.pois.length + 1);
    assert.ok(base.get(poi.id), "the new POI is in the scene");
    assert.equal(searchPlaces(base, "reading corner", 3)[0]?.id, poi.id, "search finds it first");

    // A second add on top of the file keeps both.
    const second = newPoi("Coat hook", emptyEdits(scene), base);
    assert.notEqual(second.id, poi.id);
    addPoiToFile(root, scene, { poi: second });
    assert.equal(read(root, "pois.json").pois.length, bundle.pois.length + 2);
  });

  test(`${scene}: bad input is refused and nothing is written`, () => {
    const root = tempScene(scene);
    const poi = newPoi("Lamp");
    assert.throws(() => addPoiToFile(root, "../etc", { poi }), /bad scene id/);
    assert.throws(() => addPoiToFile(root, "no-such-scene", { poi }), /no scene folder/);
    assert.throws(() => addPoiToFile(root, scene, { poi: { ...poi, id: "../../x" } }), /bad poi id/);
    assert.throws(() => addPoiToFile(root, scene, { poi: { ...poi, label: "" } }), /bad poi label/);
    assert.throws(() => addPoiToFile(root, scene, { poi: { ...poi, kind: "object" } }), /only manual/);
    assert.throws(() => addPoiToFile(root, scene, { poi, thumbnail: "data:image/png;base64,AAAA" }), /JPEG/);
    assert.equal(existsSync(join(root, scene, "pois.json")), false);

    addPoiToFile(root, scene, { poi });
    assert.throws(() => addPoiToFile(root, scene, { poi }), /already there/);
  });

  test(`${scene}: a pois.json link into the outputs folder is written at its target`, () => {
    // As in build/assets: pois.json links to a copy of the pipeline's POI file under outputs/.
    const root = tempScene(scene);
    const outputs = mkdtempSync(join(tmpdir(), "gausswalk-outputs-"));
    roots.push(outputs);
    const copy = join(outputs, "scene_pois", scene, "pois.json");
    mkdirSync(join(outputs, "scene_pois", scene), { recursive: true });
    const real = new URL(`../build/assets/${scene}/pois.json`, import.meta.url).pathname;
    copyFileSync(existsSync(real) ? realpathSync(real) : join(root, scene, "nav_bundle.json"), copy);
    const pipelineCount = JSON.parse(readFileSync(copy, "utf8")).pois.length;
    symlinkSync(copy, join(root, scene, "pois.json"));
    // An empty pois_thumbs folder left by an older version is replaced by the link.
    mkdirSync(join(root, scene, "pois_thumbs"));

    const poi = newPoi("Wall clock");
    addPoiToFile(root, scene, { poi, thumbnail: realJpeg(scene, bundle) }, { linkRoot: outputs });
    assert.ok(lstatSync(join(root, scene, "pois.json")).isSymbolicLink(), "the link stays a link");
    assert.equal(readlinkSync(join(root, scene, "pois.json")), copy);
    const data = JSON.parse(readFileSync(copy, "utf8"));
    assert.equal(data.pois.length, pipelineCount + 1, "written at the link's target");
    assert.ok(Array.isArray(data.manual.add) && data.manual.add.some((a) => a.label === "Wall clock"), "manual layer added next to the pipeline's own keys");
    assert.ok(existsSync(join(outputs, "scene_pois", scene, "pois_thumbs", `${poi.id}.jpg`)), "picture next to the real file");
    assert.ok(lstatSync(join(root, scene, "pois_thumbs")).isSymbolicLink(), "pictures linked into the scene folder");
    assert.ok(existsSync(join(root, scene, data.pois.at(-1).thumbnail)), "picture served from the scene folder");

    assert.equal(removePoiFromFile(root, scene, poi.id, { linkRoot: outputs }), true);
    assert.equal(JSON.parse(readFileSync(copy, "utf8")).pois.length, pipelineCount);
    assert.equal(existsSync(join(outputs, "scene_pois", scene, "pois_thumbs", `${poi.id}.jpg`)), false);

    // The same link is refused when the allowed folder is somewhere else.
    assert.throws(() => addPoiToFile(root, scene, { poi }, { linkRoot: join(tmpdir(), "not-outputs") }), /link outside/);
  });

  test(`${scene}: a scene folder or pois.json that is a link is not written through`, () => {
    const root = tempScene(scene);
    const linked = mkdtempSync(join(tmpdir(), "gausswalk-link-"));
    roots.push(linked);
    symlinkSync(join(root, scene), join(linked, scene));
    assert.throws(() => addPoiToFile(linked, scene, { poi: newPoi("Lamp") }), /not a link/);

    writeFileSync(join(linked, "elsewhere.json"), "{}");
    symlinkSync(join(linked, "elsewhere.json"), join(root, scene, "pois.json"));
    assert.throws(() => addPoiToFile(root, scene, { poi: newPoi("Lamp") }), /is a link/);
    assert.equal(readFileSync(join(linked, "elsewhere.json"), "utf8"), "{}");
  });

  test(`${scene}: remove takes the POI, its search document and its picture out`, () => {
    const root = tempScene(scene);
    const poi = newPoi("Umbrella stand");
    addPoiToFile(root, scene, { poi, search_doc: searchDocument(poi, kit.rooms), thumbnail: realJpeg(scene, bundle) });
    assert.equal(removePoiFromFile(root, scene, poi.id), true);
    const data = read(root, "pois.json");
    assert.equal(data.pois.length, bundle.pois.length);
    assert.ok(!data.search.docs.some((d) => d.id === poi.id));
    assert.deepEqual(data.manual.add, []);
    assert.equal(existsSync(join(root, scene, "pois_thumbs", `${poi.id}.jpg`)), false);
    assert.equal(removePoiFromFile(root, scene, poi.id), false);
    assert.throws(() => removePoiFromFile(root, scene, bundle.pois[0].id), /only POIs added here/);
  });

  test(`${scene}: the HTTP API (as run by the Vite servers) adds and removes`, async () => {
    const root = tempScene(scene);
    const api = poisApi(root);
    const server = createServer((req, res) => api(req, res, () => {
      res.statusCode = 404;
      res.end("not the API");
    }));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const poi = newPoi("Shoe rack");
      const post = (body) => fetch(`${base}/api/pois/${scene}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      // Two adds sent at once are written one after the other; both end up in the file.
      const other = { ...newPoi("Key bowl"), id: poi.id.replace("shoe-rack", "key-bowl") };
      const [a, b] = await Promise.all([post({ poi, thumbnail: realJpeg(scene, bundle) }), post({ poi: other })]);
      assert.equal(a.status, 201);
      assert.equal(b.status, 201);
      assert.equal((await a.json()).poi.thumbnail, `pois_thumbs/${poi.id}.jpg`);
      assert.equal(read(root, "pois.json").pois.length, bundle.pois.length + 2);

      assert.equal((await post({ poi })).status, 409);
      assert.equal((await fetch(`${base}/api/pois/${scene}`, { method: "POST", body: "{not json" })).status, 400);
      assert.equal((await fetch(`${base}/api/pois/${scene}`)).status, 405);
      assert.equal((await fetch(`${base}/elsewhere`)).status, 404, "other paths go to the next handler");

      const removed = await fetch(`${base}/api/pois/${scene}/${encodeURIComponent(poi.id)}`, { method: "DELETE" });
      assert.deepEqual(await removed.json(), { removed: true });
      assert.equal(read(root, "pois.json").pois.length, bundle.pois.length + 1);
    } finally {
      server.close();
    }
  });
}
