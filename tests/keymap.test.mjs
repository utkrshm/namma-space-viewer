// Tests of the keymap card's content (src/ui/keymap-data.ts) and the camera easing used by the
// free-fly controls (src/easing.ts).
//
//   npm run test:keymap

import assert from "node:assert/strict";
import { test } from "node:test";
import { KEYMAP } from "../src/ui/keymap-data.ts";
import { smoothDamp } from "../src/easing.ts";

test("the keymap card has the groups and keys asked for", () => {
  const titles = KEYMAP.map((g) => g.title);
  assert.ok(titles.includes("Movement"));
  assert.ok(titles.includes("Navigation"));
  const keysOf = (title) => KEYMAP.find((g) => g.title === title).rows.flatMap((r) => r.keys);
  for (const key of ["F", "G", "R", "L"]) assert.ok(keysOf("Navigation").includes(key), `${key} in Navigation`);
  assert.ok(!titles.includes("Capture path"), "no capture-path group: the path is not played");
  assert.ok(keysOf("Movement").includes("␣"), "Space jumps");
  // Outside edit mode (src/edit-mode.ts; Node has no page URL) there is no + and a label click walks.
  assert.ok(!keysOf("Navigation").includes("+"), "+ only in edit mode");
  for (const key of ["W", "A", "S", "D", "Q", "E", "Shift", "Drag", "←"]) assert.ok(keysOf("Movement").includes(key), `${key} in Movement`);
  const all = KEYMAP.flatMap((g) => g.rows);
  assert.ok(!all.some((r) => r.keys.includes("C") || r.keys.includes("P")), "neither C nor P is a key: the capture path is not played");
  assert.ok(!all.some((r) => /capture path|\bplay\b/i.test(`${r.action} ${r.note ?? ""}`)), "no row plays the capture path");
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
