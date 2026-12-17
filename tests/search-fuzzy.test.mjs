// Tests of the place search's typos, synonyms, half-typed words and joined words
// (src/poi/search.ts, fuzzy.ts, synonyms.ts): on a small set of made-up places in the real house
// bundle, then on the real scenes in build/assets/ (with their pois.json, as the viewer loads
// them). No mocks: the kit is the real one, and its own hits must still come up.
//
//   npm run test:search

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { createNavKit } from "../src/nav/kit/navkit.js";
import { editDistance, trigramSimilarity, wordScore } from "../src/poi/fuzzy.ts";
import { addPoi, applyEdits, emptyEdits, mergedKit } from "../src/poi/model.ts";
import { parsePoiFile, sceneBundle } from "../src/poi/scene-pois.ts";
import { searchPlaces } from "../src/poi/search.ts";
import { SYNONYM_GROUPS } from "../src/poi/synonyms.ts";

const ASSETS = new URL("../build/assets/", import.meta.url).pathname;
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const HOUSE = existsSync(`${ASSETS}house/nav_bundle.json`) ? read(`${ASSETS}house/nav_bundle.json`) : null;
const skip = !HOUSE && "no build/assets/house/nav_bundle.json";
const options = HOUSE ? { viewerFromWorld: read(`${ASSETS}house/meta.json`).viewer_from_world } : {};

/** A POI as pois.json has it, with only what the search reads filled in. */
function place(id, label, { aliases = [], category = null, room = "Room A", xy = [0, 0] } = {}) {
  return {
    id, label, category, aliases, hints: [], kind: "object", confidence: 0.9, room,
    centre_m: [xy[0], xy[1], 0], box: {}, standing_point: null, view: null, thumbnail: null, route_from_start: null,
  };
}

/** A kit over the house's grid and rooms with these POIs instead of its own. */
function kitOf(pois) {
  return createNavKit(applyEdits({ ...HOUSE, pois }, emptyEdits("")), options);
}

const FIXTURE = [
  place("sofa-c", "sofa", { aliases: ["couch"], category: "seating", room: "Room C" }),
  place("sofa-b", "sofa", { category: "seating", room: "Room B" }),
  place("table-b", "table", { category: "table", room: "Room B" }),
  place("lamp-b", "table lamp", { category: "lighting", room: "Room B" }),
  place("screen", "projector screen", { category: "projector screen" }),
  place("monitor", "monitor", { category: "electronics" }),
  place("exit", "EXIT", { category: "emergency exit sign" }),
  place("stairs", "staircase", { category: "staircase" }),
  place("gents", "restroom (Gents)", { category: "restroom" }),
  place("counter", "kitchen counter", { aliases: ["worktop"], category: "kitchen furniture" }),
  place("wardrobe", "wardrobe", { aliases: ["almirah"], category: "storage" }),
  place("cabinet", "cabinet", { aliases: ["cupboard"], category: "storage" }),
  place("room-2", "room 2", { category: "room name" }),
  place("room-3", "room 3", { category: "room name" }),
  place("bed", "bed", { category: "bedroom furniture" }),
  place("single-bed", "single bed", { aliases: ["bed"], category: "bedroom furniture" }),
  place("spotlight", "spotlight", { category: "lighting" }),
  place("podium", "podium", { category: "podium" }),
];

const ids = (hits) => hits.map((hit) => hit.id);

// ── String similarity ─────────────────────────────────────────────────

test("edit distance counts a swap of neighbours as one edit and stops early", () => {
  assert.equal(editDistance("stiar", "stair"), 1);
  assert.equal(editDistance("kichen", "kitchen"), 1);
  assert.equal(editDistance("projecter", "projector"), 1);
  assert.equal(editDistance("sofa", "table"), 5);
  assert.equal(editDistance("abcdefgh", "zzzzzzzz", 2), 3);
  assert.equal(trigramSimilarity("kitchen", "kitchen"), 1);
  assert.ok(trigramSimilarity("kichen", "kitchen") > trigramSimilarity("kichen", "chicken"));
});

test("word scores: exact > prefix > typo; short words strict; numbers never by typo", () => {
  assert.equal(wordScore("sofa", "sofa"), 1);
  assert.equal(wordScore("sof", "sofa"), 0.8);
  assert.equal(wordScore("so", "sofa"), 0, "a 2-letter word that is not being typed is no prefix");
  assert.ok(wordScore("so", "sofa", true) > 0.5, "while typing it is");
  assert.ok(wordScore("s", "sofa", true) > 0.5);
  const typo = wordScore("sofaa", "sofa");
  assert.ok(typo >= 0.7 && typo < 0.8, `sofaa ~ sofa: ${typo}`);
  assert.equal(wordScore("bde", "bed"), 0, "under 4 letters a typo is no match");
  assert.equal(wordScore("2", "3"), 0);
  assert.equal(wordScore("405a", "405b"), 0);
  assert.equal(wordScore("2", "216", true), 0.55, "a number being typed is a prefix");
  assert.ok(wordScore("porjec", "projector", true) > 0.5, "a slip in a half word");
  assert.ok(wordScore("refridgerator", "refrigerator") >= 0.7);
});

test("the synonym table is plain lists of words", () => {
  assert.ok(SYNONYM_GROUPS.length > 20);
  for (const group of SYNONYM_GROUPS) {
    assert.ok(group.length >= 2, `${group} has no synonym`);
    for (const word of group) assert.match(word, /^[a-z][a-z ]*$/, `${word} in ${group}`);
  }
});

// ── A made-up scene ───────────────────────────────────────────────────

test("typos and swapped letters find the place", { skip }, () => {
  const kit = kitOf(FIXTURE);
  assert.ok(["sofa-b", "sofa-c"].includes(searchPlaces(kit, "sofaa", 3)[0].id));
  assert.equal(searchPlaces(kit, "kichen", 3)[0].id, "counter");
  assert.equal(searchPlaces(kit, "projecter", 3)[0].id, "screen");
  assert.equal(searchPlaces(kit, "tabel", 3)[0].id, "table-b");
  assert.equal(searchPlaces(kit, "staircsae", 3)[0].id, "stairs");
  assert.equal(searchPlaces(kit, "stiars", 3)[0].id, "stairs", "a typo of a synonym (stairs) of the name");
  assert.deepEqual(searchPlaces(kit, "bde", 3), [], "short words must be typed right");
});

test("synonyms work both ways and score below the place's own word", { skip }, () => {
  const sofa = kitOf([place("s", "sofa")]);
  const couch = kitOf([place("c", "couch")]);
  assert.deepEqual(ids(searchPlaces(sofa, "settee", 3)), ["s"]);
  assert.deepEqual(ids(searchPlaces(sofa, "couch", 3)), ["s"]);
  assert.deepEqual(ids(searchPlaces(couch, "sofa", 3)), ["c"]);
  assert.ok(searchPlaces(sofa, "couch", 1)[0].score < searchPlaces(sofa, "sofa", 1)[0].score);

  const kit = kitOf(FIXTURE);
  for (const word of ["loo", "toilet", "washroom", "wc"]) assert.equal(searchPlaces(kit, word, 3)[0]?.id, "gents", word);
  assert.equal(searchPlaces(kit, "gents toilet", 3)[0].id, "gents");
  assert.equal(searchPlaces(kit, "lectern", 3)[0].id, "podium");
  assert.equal(searchPlaces(kit, "steps", 3)[0].id, "stairs");
  // An alias reached through a synonym: closet -> cupboard, the cabinet's alias.
  const closet = searchPlaces(kit, "closet", 5);
  assert.equal(closet[0].id, "wardrobe");
  assert.ok(closet.some((hit) => hit.id === "cabinet"));
});

test("multi-word synonyms match as a phrase, with or without the space", { skip }, () => {
  const kit = kitOf(FIXTURE);
  assert.equal(searchPlaces(kit, "way out", 3)[0].id, "exit");
  assert.equal(searchPlaces(kit, "wayout", 3)[0].id, "exit");
  assert.equal(searchPlaces(kit, "emergency exit", 3)[0].id, "exit");
  assert.ok(!ids(searchPlaces(kit, "way", 5)).includes("exit"), "half a phrase is not the phrase");
  // "projector screen" is a synonym of monitor: the screen itself first, the monitor after.
  const screen = ids(searchPlaces(kit, "projector screen", 5));
  assert.equal(screen[0], "screen");
  assert.ok(screen.includes("monitor"));
  assert.equal(searchPlaces(kit, "display", 3)[0].id, "monitor");
});

test("missing and extra spaces", { skip }, () => {
  const kit = kitOf(FIXTURE);
  assert.equal(searchPlaces(kit, "tablelamp", 3)[0].id, "lamp-b");
  assert.equal(searchPlaces(kit, "spot light", 3)[0].id, "spotlight");
  assert.equal(searchPlaces(kit, "kitchencounter", 3)[0].id, "counter");
});

test("the word being typed is a prefix, from its first letter", { skip }, () => {
  const kit = kitOf(FIXTURE);
  assert.ok(ids(searchPlaces(kit, "s", 20)).includes("sofa-b"));
  assert.ok(["sofa-b", "sofa-c"].includes(searchPlaces(kit, "so", 3)[0].id));
  assert.equal(searchPlaces(kit, "table l", 3)[0].id, "lamp-b");
  assert.equal(searchPlaces(kit, "proj scr", 3)[0].id, "screen");
  assert.equal(searchPlaces(kit, "kitchen cou", 3)[0].id, "counter");
  assert.equal(searchPlaces(kit, "porjec", 3)[0].id, "screen", "a slip in the half word");
  assert.deepEqual(ids(searchPlaces(kitOf([place("aisle", "aisle")]), "a", 5)), ["aisle"], "a stop word typed alone is still a prefix");
});

test("numbers never match by typo", { skip }, () => {
  const kit = kitOf(FIXTURE);
  for (const [query, right, wrong] of [["room 2", "room-2", "room-3"], ["room 3", "room-3", "room-2"]]) {
    const hits = ids(searchPlaces(kit, query, 10));
    assert.equal(hits[0], right);
    assert.ok(!hits.includes(wrong), `${query} finds ${wrong}`);
  }
  // With no place of that number, places sharing the other words stay, and say what is missing.
  const none = searchPlaces(kit, "room 9", 10);
  assert.ok(none.some((hit) => hit.id === "room-2"));
  assert.ok(none.every((hit) => hit.unmatched.includes("9")));
});

test("exact names come first, then aliases and synonyms, then typos", { skip }, () => {
  const kit = kitOf(FIXTURE);
  assert.deepEqual(ids(searchPlaces(kit, "bed", 2)), ["bed", "single-bed"]);
  assert.equal(searchPlaces(kit, "table", 2)[0].id, "table-b");
  const exit = searchPlaces(kit, "exit", 1)[0].score;
  const synonym = searchPlaces(kit, "way out", 1)[0].score;
  const typo = searchPlaces(kit, "exti", 1)[0]?.score ?? 0;
  assert.ok(exit > synonym && synonym > typo, `${exit} > ${synonym} > ${typo}`);
  assert.ok(searchPlaces(kit, "worktop", 1)[0].score > searchPlaces(kit, "workotp", 1)[0].score);
});

test('"X in Y" place phrases still work, with typos and synonyms', { skip }, () => {
  const kit = kitOf(FIXTURE);
  assert.deepEqual(ids(searchPlaces(kit, "sofa in room b", 5)), ["sofa-b"]);
  assert.deepEqual(ids(searchPlaces(kit, "sofa in room c", 5)), ["sofa-c"]);
  assert.deepEqual(ids(searchPlaces(kit, "settee in room c", 5)), ["sofa-c"]);
  assert.deepEqual(ids(searchPlaces(kit, "sofaa in room b", 5)), ["sofa-b"]);
  assert.equal(searchPlaces(kit, "lamp in room b", 5)[0].id, "lamp-b");
});

test("why a place matched, and what matched nothing", { skip }, () => {
  const kit = kitOf(FIXTURE);
  const typo = searchPlaces(kit, "couhc", 1)[0];
  assert.equal(typo.id, "sofa-c");
  assert.deepEqual(typo.matched, ["couch"]);
  assert.deepEqual(searchPlaces(kit, "couch", 1)[0].matched, [], "typed as it is: nothing to explain");
  assert.deepEqual(searchPlaces(kit, "sofa", 1)[0].matched, []);
  assert.deepEqual(searchPlaces(kit, "closet", 5).find((hit) => hit.id === "cabinet").matched, ["cupboard"]);
  assert.deepEqual(searchPlaces(kit, "loo", 1)[0].matched, [], "a synonym of the name is plain from the name");
  // The kit alone would call "settee" unmatched too.
  const settee = searchPlaces(kit, "settee sofa zzz", 3)[0];
  assert.ok(settee.id.startsWith("sofa"));
  assert.deepEqual(settee.unmatched, ["zzz"]);
});

test("results are the same every time, ties in id order", { skip }, () => {
  const kit = kitOf(FIXTURE);
  for (const query of ["sofa", "s", "light", "room", "stiars"]) {
    const first = searchPlaces(kit, query, 20);
    assert.deepEqual(searchPlaces(kit, query, 20), first);
    for (let i = 1; i < first.length; i++) {
      const [a, b] = [first[i - 1], first[i]];
      assert.ok(a.score > b.score || (a.score === b.score && a.id < b.id), `${query}: ${a.id} before ${b.id}`);
    }
  }
});

test("a place added in the viewer is found with typos and synonyms", { skip }, () => {
  const base = createNavKit(HOUSE, options);
  const spot = [...base.rooms[0].centre_m, 0];
  let { edits, poi } = addPoi(emptyEdits("house"), base, "Quokka Sculpture", spot);
  const lavatory = addPoi(edits, base, "Lavatory", spot);
  edits = lavatory.edits;
  const merged = mergedKit(HOUSE, edits, options);
  assert.equal(searchPlaces(merged, "quoka sculpure", 3)[0].id, poi.id);
  assert.equal(searchPlaces(merged, "quok", 3)[0].id, poi.id);
  assert.equal(searchPlaces(merged, "loo", 3)[0].id, lavatory.poi.id);
});

// ── The real scenes ───────────────────────────────────────────────────

const SCENES = ["house", "room", "auditorium"].filter((id) => existsSync(`${ASSETS}${id}/nav_bundle.json`) && existsSync(`${ASSETS}${id}/pois.json`));
const sceneKit = (id) => {
  const nav = read(`${ASSETS}${id}/nav_bundle.json`);
  const file = parsePoiFile(readFileSync(`${ASSETS}${id}/pois.json`, "utf8"));
  return createNavKit(sceneBundle(nav, file), { viewerFromWorld: nav.transforms.viewer_from_world });
};

const QUERIES = [
  "sofa", "couch", "couhc", "sofaa", "s", "so", "bed", "bed in room b", "lamp near bed", "chair in room", "kichen", "fridge",
  "refridgerator", "table", "tabel", "wardobe", "window", "door", "speaker", "projecter", "stiars", "exit", "way out", "light",
  "room", "room b", "room 2", "room 9", "seat", "seating rows", "podium", "lectern", "stage", "table near window", "zzzxx",
];

for (const id of SCENES) {
  test(`${id}: every hit of the kit still comes up`, () => {
    const kit = sceneKit(id);
    for (const query of QUERIES) {
      const ours = new Set(ids(searchPlaces(kit, query, 1000)));
      // Bar places that miss a typed number while another place has it (the one rule added on top).
      const hits = kit.search(query, 1000);
      const numbered = hits.some((hit) => !hit.unmatched.some((word) => /\d/.test(word)));
      for (const hit of hits) {
        if (numbered && hit.unmatched.some((word) => /\d/.test(word))) continue;
        assert.ok(ours.has(hit.id), `${query}: the kit finds ${hit.label} (${hit.id})`);
      }
    }
  });

  test(`${id}: every place comes first for its own name`, () => {
    const kit = sceneKit(id);
    for (const poi of kit.pois) {
      const top = searchPlaces(kit, poi.label, 3)[0];
      assert.equal(top.label, poi.label, `${poi.label}: top hit is ${top.label}`);
    }
  });

  test(`${id}: a keystroke takes a few milliseconds`, () => {
    const kit = sceneKit(id);
    searchPlaces(kit, "warm up");
    const typed = "projecter screen near the stage";
    const start = performance.now();
    for (let i = 1; i <= typed.length; i++) searchPlaces(kit, typed.slice(0, i), 40);
    const each = (performance.now() - start) / typed.length;
    assert.ok(each < 10, `${each.toFixed(2)} ms a keystroke`);
  });
}

test("house: everyday words find the house's places", { skip: !SCENES.includes("house") && "no house scene" }, () => {
  const kit = sceneKit("house");
  const top = (query) => searchPlaces(kit, query, 1)[0]?.label;
  assert.equal(top("couhc"), "sofa");
  assert.equal(top("settee"), "sofa");
  assert.equal(top("refridgerator"), "refrigerator");
  assert.equal(top("closet"), "wardrobe");
  assert.equal(top("tv"), "television");
  assert.equal(top("wardobe"), "wardrobe");
  assert.ok(searchPlaces(kit, "kichen", 5).some((hit) => hit.label === "kitchen counter"));
});
