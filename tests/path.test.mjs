// Tests of the follow-path stops (src/path/stops.ts) on the real capture paths and rooms of the
// scenes in build/assets/, the keymap card's content (src/ui/keymap-data.ts), and the camera
// easing used by the free-fly controls (src/easing.ts).
//
//   npm run test:path

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { createNavKit } from "../src/nav/kit/navkit.js";
import { nextStop, pathStops, previousStop, stopIndexAt } from "../src/path/stops.ts";
import { KEYMAP } from "../src/ui/keymap-data.ts";
import { smoothDamp } from "../src/easing.ts";

const SCENES = ["room", "house"].filter((id) => existsSync(new URL(`../build/assets/${id}/poses.json`, import.meta.url)));
test("scenes are available", { skip: SCENES.length === 0 && "no build/assets/<scene>/poses.json" }, () => assert.ok(SCENES.length));

for (const scene of SCENES) {
  const read = (name) => JSON.parse(readFileSync(new URL(`../build/assets/${scene}/${name}`, import.meta.url), "utf8"));
  const poses = read("poses.json").frames;
  const meta = read("meta.json");
  const kit = createNavKit(read("nav_bundle.json"), { viewerFromWorld: meta.viewer_from_world });
  const times = poses.map((p) => p.t);
  const rooms = poses.map((p) => kit.roomAt(kit.floorFromViewerPoint(p.p))?.id ?? null);
  const stops = pathStops(times, rooms);

  test(`${scene}: stops cover the whole path, in order, with sensible lengths`, () => {
    assert.ok(stops.length >= 2, `${stops.length} stops`);
    assert.equal(stops[0].t, times[0]);
    const ends = [...stops.slice(1).map((s) => s.t), times.at(-1)];
    stops.forEach((stop, i) => {
      assert.ok(ends[i] > stop.t, "strictly increasing");
      assert.ok(ends[i] - stop.t <= 40 + 1e-6, `stop ${i} is at most 40 s`);
      if (i > 0) assert.ok(ends[i] - stop.t >= 6 - 1e-6 || i === stops.length - 1, `stop ${i} is at least 6 s`);
    });
    const known = new Set(kit.rooms.map((r) => r.id));
    assert.ok(stops.every((s) => s.room === null || known.has(s.room)));
  });

  test(`${scene}: a stop starts where the camera has entered its room`, () => {
    for (const stop of stops.slice(1)) {
      if (stop.room === null) continue;
      const i = times.findIndex((t) => t >= stop.t - 1e-9);
      // Either a room change (the room of the pose) or an even split inside the same room.
      const before = stops.filter((s) => s.t < stop.t).at(-1);
      assert.ok(rooms[i] === stop.room || before.room === stop.room, `stop at ${stop.t.toFixed(1)} s`);
    }
  });

  test(`${scene}: previous / next behave like a player's buttons`, () => {
    const mid = stops[1].t + 3;
    assert.equal(stopIndexAt(stops, mid), 1);
    assert.equal(nextStop(stops, mid), stops[2]?.t ?? null);
    assert.equal(previousStop(stops, mid), stops[1].t, "more than 1.5 s in: back to the start of this stop");
    assert.equal(previousStop(stops, stops[1].t + 0.5), stops[0].t, "just after a start: the stop before");
    assert.equal(previousStop(stops, times[0]), times[0]);
    assert.equal(nextStop(stops, times.at(-1)), null);
  });
}

test("stops without rooms cut the path into equal parts of at most 40 s", () => {
  const times = Array.from({ length: 1001 }, (_, i) => i * 0.1); // 100 s
  const stops = pathStops(times, times.map(() => null));
  assert.deepEqual(stops.map((s) => Math.round(s.t * 1000) / 1000), [0, 33.333, 66.667]);
});

test("a short visit to another room does not make a stop", () => {
  const times = Array.from({ length: 601 }, (_, i) => i * 0.1); // 60 s
  const rooms = times.map((t) => (t < 20 ? "A" : t < 21 ? "B" : t < 40 ? "A" : "C"));
  assert.deepEqual(pathStops(times, rooms).map((s) => [Math.round(s.t), s.room]), [[0, "A"], [40, "C"]]);
});

test("the keymap card has the groups and keys asked for", () => {
  const titles = KEYMAP.map((g) => g.title);
  assert.ok(titles.includes("Movement"));
  assert.ok(titles.includes("Navigation"));
  const keysOf = (title) => KEYMAP.find((g) => g.title === title).rows.flatMap((r) => r.keys);
  for (const key of ["F", "G", "R", "L"]) assert.ok(keysOf("Navigation").includes(key), `${key} in Navigation`);
  assert.ok(keysOf("Capture path").includes("P"), "P plays / pauses the path");
  assert.ok(keysOf("Movement").includes("␣"), "Space jumps");
  // Outside edit mode (src/edit-mode.ts; Node has no page URL) there is no + and a label click walks.
  assert.ok(!keysOf("Navigation").includes("+"), "+ only in edit mode");
  for (const key of ["W", "A", "S", "D", "Q", "E", "Shift", "Drag", "←"]) assert.ok(keysOf("Movement").includes(key), `${key} in Movement`);
  const all = KEYMAP.flatMap((g) => g.rows);
  assert.match(all.find((r) => r.keys.includes("C")).action, /capture path/i);
  assert.match(all.find((r) => r.keys.includes("F")).action, /search/i);
  assert.match(all.find((r) => r.keys.includes("S")).action, /back/i);
  assert.ok(!all.some((r) => /S opens/.test(r.note ?? "")), "no stale note about S");
  assert.ok(all.some((r) => r.keys.includes("?")));
  assert.match(all.find((r) => r.keys.includes("Click") && r.note === "Click its label").action, /walk to/i);
  // The arrow keys move like W A S D (they no longer turn or skip path stops).
  const arrows = all.filter((r) => r.keys.includes("←"));
  assert.ok(arrows.length === 1 && /move left/i.test(arrows[0].action));
});

test("camera easing settles on its goal in about 0.2 s without overshoot", () => {
  const velocity = { v: 0 };
  let x = 0;
  const trace = [];
  for (let frame = 0; frame < 60; frame++) {
    x = smoothDamp(x, 1, velocity, 0.1, 1 / 60);
    trace.push(x);
  }
  assert.ok(trace.every((v) => v <= 1 + 1e-9), "never past the goal");
  assert.ok(trace[5] > 0.15 && trace[5] < 0.6, `eases in (${trace[5].toFixed(2)} after 0.1 s)`);
  assert.ok(trace[17] > 0.95, `nearly there after 0.3 s (${trace[17].toFixed(3)})`);
});
