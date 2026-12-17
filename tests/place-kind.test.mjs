// POIs and rooms are told apart (src/nav/place-kind.ts), also on the Auditorium, whose rooms
// carry a `category` as POIs do: a room taken for a POI was planned as a view of a POI and the
// planning threw (it has no box), so choosing a room there did nothing.
//
//   node --test tests/place-kind.test.mjs

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { createNavKit } from "../src/nav/kit/navkit.js";
import { isPoi } from "../src/nav/place-kind.ts";

const scenes = [
  ["New Home", new URL("./fixtures/house.nav_bundle.json", import.meta.url)],
  ["Room", new URL("./fixtures/room.nav_bundle.json", import.meta.url)],
  ["Auditorium", new URL("../build/assets/auditorium/nav_bundle.json", import.meta.url)],
];

for (const [name, url] of scenes) {
  test(`${name}: every POI is a POI and every room a room`, { skip: !existsSync(url) && `no ${name} bundle here` }, () => {
    const kit = createNavKit(JSON.parse(readFileSync(url, "utf8")), {});
    assert.ok(kit.pois.length > 0 && kit.rooms.length > 0);
    for (const poi of kit.pois) assert.equal(isPoi(kit.get(poi.id)), true, poi.id);
    for (const room of kit.rooms) assert.equal(isPoi(kit.get(room.id)), false, room.id);
  });
}

test("a room with a category is still a room", () => {
  assert.equal(isPoi({ id: "r", label: "Stage", category: "stage", polygon_m: [[0, 0], [1, 0], [1, 1]] }), false);
  assert.equal(isPoi({ id: "p", label: "Chair", category: "chair", box: {} }), true);
});
