// Browser check of the Gausswalk interface in real Chrome: loading screen, header that hides and
// comes back at the top edge, the controls card (?), search (F), show / hide places (P), adding a
// place (+) and its saving to the scene's pois.json, follow-path mode (C, Space, ← / →), the
// captures.studio-style drag and movement, the joystick, and the plan with only the self pointer.
//
//   npm run build && npx vite preview --port 4178 &
//   node tests/browser/gausswalk-check.mjs <scene-id> <out-dir>
//
// Uses the real GPU through ANGLE/Vulkan (headless). SOFTWARE=1 uses SwiftShader instead (slow).
// Aholo is the default; QUERY="?renderer=spark" runs it on the Spark path. Needs puppeteer-core: PUPPETEER_CORE=<path to its folder>. The + check writes a POI to
// build/assets/<scene>/pois.json through the local API and removes it again at the end (the file
// is restored to what it was). Exits non-zero when a check fails.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const SCENE = process.argv[2] ?? "new-home-r2";
const OUT = resolve(process.argv[3] ?? "outputs/site_gausswalk");
const PORT = process.env.PORT ?? "4178";
const ASSETS = new URL("../../build/assets/", import.meta.url).pathname;
const puppeteer = createRequire(import.meta.url)(process.env.PUPPETEER_CORE ?? "/home/utkarsh/r2-wt/viewer-app/node_modules/puppeteer-core");
mkdirSync(OUT, { recursive: true });

const GL = process.env.SOFTWARE
  ? ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"]
  : ["--use-angle=vulkan", "--enable-features=Vulkan"];
const browser = await puppeteer.launch({
  executablePath: "/usr/bin/google-chrome",
  headless: true,
  args: ["--no-sandbox", "--ignore-gpu-blocklist", ...GL],
  protocolTimeout: 1800000,
  defaultViewport: { width: 1440, height: 900 },
});
const page = await browser.newPage();
const log = [];
page.on("console", (m) => log.push(`${m.type()}: ${m.text()}`));
page.on("pageerror", (e) => log.push(`pageerror: ${e.message}`));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = (name) => page.screenshot({ path: `${OUT}/${SCENE}-${name}.png` });
let failures = 0;
function check(name, ok, detail = "") {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name} ${detail}`);
}
const camera = () =>
  page.evaluate(() => {
    const { viewer, THREE } = window.gausswalk;
    const c = viewer.camera;
    const e = new THREE.Euler().setFromQuaternion(c.quaternion, "YXZ");
    const f = new THREE.Vector3(0, 0, -1).applyQuaternion(c.quaternion);
    return { x: c.position.x, y: c.position.y, z: c.position.z, yaw: e.y, pitch: e.x, fov: c.fov, forward: [f.x, f.y, f.z] };
  });
const player = () => page.evaluate(() => { const p = window.gausswalk.player; return { active: p.active, playing: p.playing, attached: p.isAttached, t: p.t, index: p.stopIndex, stops: p.stops.length }; });
const columnTop = () => page.$eval("#column", (c) => c.getBoundingClientRect().top);
const angle = (a) => Math.atan2(Math.sin(a), Math.cos(a));
const holdKey = async (code, ms) => { await page.keyboard.down(code); await sleep(ms); await page.keyboard.up(code); await sleep(500); };

const poisPath = `${ASSETS}${SCENE}/pois.json`;
const poisBefore = existsSync(poisPath) ? readFileSync(poisPath, "utf8") : null;

try {
  // 1. Loading screen (slowed network so it can be seen) ---------------------------------
  const cdp = await page.createCDPSession();
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 20, downloadThroughput: 3e6, uploadThroughput: 1e6 });
  await page.goto(`http://localhost:${PORT}/${process.env.QUERY ?? ""}#${SCENE}`, { waitUntil: "domcontentloaded" });
  await sleep(3000);
  await shot("01-loading");
  const loading = await page.evaluate(() => ({
    shown: !document.getElementById("loader").classList.contains("done"),
    status: document.getElementById("loader-status").textContent,
    preview: document.getElementById("loader-preview").classList.contains("visible"),
    spinner: !!document.querySelector(".spinner, [class*=spin]"),
  }));
  check("loading screen shows progress, the blurred picture and no spinner", loading.shown && /%|Fetching|Preparing/.test(loading.status) && loading.preview && !loading.spinner, JSON.stringify(loading));
  await page.waitForSelector("#loader.done", { timeout: 600000 });
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await page.waitForFunction(() => window.gausswalk.poi.markerCount > 0, { timeout: 60000 });
  await sleep(800);

  // 2. Header: shown first, hides, comes back at the top edge with the plan moving down ---
  check("title is Gausswalk", (await page.$eval(".brand-name", (b) => b.textContent)) === "Gausswalk");
  check("no capture video or video controls on the page", await page.evaluate(() => !document.querySelector("video, .card-video, #scrub")));
  const viewport = await page.$eval("#viewport canvas", (c) => { const r = c.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; });
  check("the splat fills the window", viewport[0] === 0 && viewport[1] === 0 && viewport[2] === 1440 && viewport[3] === 900, viewport.join(","));
  const openTop = await columnTop();
  check("header is shown at first", await page.evaluate(() => document.body.classList.contains("header-open")), `plan top ${openTop}`);
  await shot("02-ready-header");
  await page.mouse.move(720, 500);
  await sleep(4200);
  const hiddenTop = await columnTop();
  check("header hides after the scene is ready; the plan moves up", (await page.evaluate(() => !document.body.classList.contains("header-open"))) && hiddenTop < openTop - 40, `plan top ${hiddenTop}`);
  await shot("03-header-hidden");
  await page.mouse.move(720, 2);
  await sleep(700);
  const hoverTop = await columnTop();
  check("pointer at the very top brings the header and moves the plan down", (await page.evaluate(() => document.body.classList.contains("header-open"))) && hoverTop > hiddenTop + 40, `plan top ${hoverTop}`);
  await shot("04-header-hover");
  await page.mouse.move(720, 500);
  await sleep(1500);
  check("header hides again when the pointer leaves", await page.evaluate(() => !document.body.classList.contains("header-open")));

  // 3. Plan: only the self pointer ----------------------------------------------------------
  // Every pixel that differs from the plan image must be part of the self pointer (its arrow and
  // view cone, within 46 px of your position): no path, capture camera, rooms, routes or dots.
  const plan = await page.evaluate(() => {
    const { minimap, viewer } = window.gausswalk;
    const c = minimap.element;
    const now = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    const base = minimap.base.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    const dpr = c.width / c.clientWidth;
    const [px, py] = minimap.toCanvas(viewer.camera.position.x, viewer.camera.position.z);
    let changed = 0, outside = 0;
    for (let i = 0; i < now.length; i += 4) {
      if (Math.abs(now[i] - base[i]) + Math.abs(now[i + 1] - base[i + 1]) + Math.abs(now[i + 2] - base[i + 2]) < 12) continue;
      changed++;
      const x = (i / 4) % c.width, y = Math.floor(i / 4 / c.width);
      if (Math.hypot(x / dpr - px, y / dpr - py) > 47) outside++;
    }
    return { changed, outside, legend: [...document.querySelectorAll(".card-map .legend span")].map((s) => s.textContent) };
  });
  check("plan shows only the self pointer and (when planned) the route: no capture path, capture camera, rooms or dots", plan.changed > 50 && plan.outside === 0 && plan.legend.join() === "You,Route", JSON.stringify(plan));
  await (await page.$(".card-map")).screenshot({ path: `${OUT}/${SCENE}-05-plan.png` });

  // 4. Drag to look (captures.studio: 2π per view height, drag right = look right) --------
  let before = await camera();
  await page.mouse.move(720, 450);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) { await page.mouse.move(720 + i * 10, 450); await sleep(16); }
  await page.mouse.up();
  await sleep(600);
  let after = await camera();
  const expected = (-2 * Math.PI * 100) / 900;
  const turned = angle(after.yaw - before.yaw);
  check("drag right 100 px turns right by 2π·100/900", Math.abs(turned - expected) < 0.12 * Math.abs(expected), `${turned.toFixed(3)} rad, expected ${expected.toFixed(3)}`);
  check("dragging does not move the camera", Math.hypot(after.x - before.x, after.y - before.y, after.z - before.z) < 1e-3);
  before = after;
  await page.mouse.move(720, 450);
  await page.mouse.down();
  for (let i = 1; i <= 5; i++) { await page.mouse.move(720, 450 + i * 6); await sleep(16); }
  await page.mouse.up();
  await sleep(600);
  after = await camera();
  check("drag down looks down", after.pitch < before.pitch - 0.1, `${(after.pitch - before.pitch).toFixed(3)} rad`);
  // Level the view again for the movement checks.
  await page.evaluate(() => { const { viewer, controls, THREE } = window.gausswalk; const e = new THREE.Euler().setFromQuaternion(viewer.camera.quaternion, "YXZ"); viewer.camera.quaternion.setFromEuler(new THREE.Euler(0, e.y, 0, "YXZ")); controls.syncFromCamera(); });

  // 5. Movement: W forward, ↓ back, Q up, E down, ← turn (free roam) ------------------------
  before = await camera();
  await holdKey("KeyW", 400);
  after = await camera();
  const moved = [after.x - before.x, after.y - before.y, after.z - before.z];
  const along = moved[0] * before.forward[0] + moved[1] * before.forward[1] + moved[2] * before.forward[2];
  check("W moves forward along the view", along > 0.15, `${along.toFixed(3)} units`);
  before = after;
  await holdKey("KeyS", 400);
  after = await camera();
  const backS = (after.x - before.x) * before.forward[0] + (after.z - before.z) * before.forward[2];
  check("S moves back (and does not open the search)", backS < -0.15 && (await page.evaluate(() => !document.querySelector(".search-layer").classList.contains("open"))), backS.toFixed(3));
  before = after;
  await holdKey("ArrowDown", 400);
  after = await camera();
  const back = (after.x - before.x) * before.forward[0] + (after.z - before.z) * before.forward[2];
  check("↓ moves back", back < -0.15, back.toFixed(3));
  before = after;
  await holdKey("KeyQ", 300);
  after = await camera();
  check("Q moves up (captures.studio)", after.y > before.y + 0.1, (after.y - before.y).toFixed(3));
  before = after;
  await holdKey("KeyE", 300);
  after = await camera();
  check("E moves down", after.y < before.y - 0.1, (after.y - before.y).toFixed(3));
  before = after;
  await holdKey("ArrowLeft", 300);
  after = await camera();
  check("← turns left in free roam (our turning)", angle(after.yaw - before.yaw) > 0.3, angle(after.yaw - before.yaw).toFixed(3));
  before = after;
  await page.mouse.move(720, 450);
  await page.mouse.wheel({ deltaY: -100 });
  await sleep(500);
  after = await camera();
  const wheel = (after.x - before.x) * before.forward[0] + (after.z - before.z) * before.forward[2];
  check("a wheel step moves a fixed small step forward", wheel > 0.03 && wheel < 0.1, wheel.toFixed(3));

  // 6. Joystick ------------------------------------------------------------------------------
  const stick = await page.$eval("#joystick", (j) => { const r = j.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
  before = await camera();
  await page.mouse.move(stick.x, stick.y);
  await page.mouse.down();
  await page.mouse.move(stick.x, stick.y - 30, { steps: 4 });
  await sleep(500);
  await page.mouse.up();
  await sleep(500);
  after = await camera();
  const pushed = (after.x - before.x) * before.forward[0] + (after.z - before.z) * before.forward[2];
  check("dragging the joystick up moves forward", pushed > 0.1, pushed.toFixed(3));

  // 7. ? opens the controls card --------------------------------------------------------------
  await page.keyboard.press("?");
  await sleep(500);
  const card = await page.evaluate(() => ({
    open: document.querySelector(".controls-layer").classList.contains("open"),
    groups: [...document.querySelectorAll(".controls-group h3")].map((h) => h.textContent),
  }));
  check("? opens the controls card with Movement and Navigation groups", card.open && card.groups.includes("Movement") && card.groups.includes("Navigation"), card.groups.join(", "));
  await shot("06-controls");
  await page.keyboard.press("Escape");
  await sleep(400);
  // The button is in the header: bring the header in first.
  await page.mouse.move(720, 2);
  await sleep(700);
  const inHeader = await page.$eval("#controls-button", (b) => !!b.closest("#topbar"));
  await page.click("#controls-button");
  await sleep(500);
  check("the See controls button sits in the header and opens it too", inHeader && (await page.evaluate(() => document.querySelector(".controls-layer").classList.contains("open"))));
  await page.keyboard.press("Escape");
  await sleep(400);

  // 8. F opens the search; results have pictures ---------------------------------------------
  await page.mouse.move(720, 500);
  await page.keyboard.press("KeyF");
  await sleep(500);
  const searchOpen = await page.evaluate(() => ({ open: document.querySelector(".search-layer").classList.contains("open"), focus: document.activeElement?.classList.contains("search-input"), value: document.activeElement?.value }));
  check("F opens the search with the cursor in it (no 'f' typed)", searchOpen.open && searchOpen.focus && searchOpen.value === "", JSON.stringify(searchOpen));
  await shot("07-search-all");
  const query = SCENE.startsWith("vyas") ? "bed" : SCENE === "corridor" ? "elevator" : "chair";
  await page.keyboard.type(query);
  await sleep(700);
  const results = await page.evaluate(() =>
    [...document.querySelectorAll(".search-result")].map((b) => ({
      label: b.querySelector(".search-label").textContent,
      caption: b.querySelector(".search-caption").textContent,
      picture: b.querySelector("img")?.naturalWidth ?? 0,
      height: b.getBoundingClientRect().height,
      thumb: b.querySelector(".search-thumb").getBoundingClientRect().width,
    })),
  );
  check(`search "${query}" finds places with a picture and a room`, results.length > 0 && results.every((r) => r.picture > 0 && r.caption.length > 0) && results.some((r) => r.label.includes(query)), JSON.stringify(results.slice(0, 3)));
  await shot("08-search-results");
  await page.keyboard.press("Enter");
  await sleep(1500);
  check("Enter flies to the first result and closes the search", await page.evaluate(() => !document.querySelector(".search-layer").classList.contains("open") && !!document.querySelector(".poi-card:not([hidden])")));

  // On a 16-inch laptop screen (1728 × 1117 CSS px) 7 to 8 results show at once.
  await page.setViewport({ width: 1728, height: 1117 });
  await sleep(600);
  await page.keyboard.press("KeyF");
  await sleep(600);
  const fit = await page.evaluate(() => {
    const list = document.querySelector(".search-results");
    const rows = [...list.querySelectorAll(".search-result")];
    const box = list.getBoundingClientRect();
    const visible = rows.filter((r) => { const b = r.getBoundingClientRect(); return b.top >= box.top - 1 && b.bottom <= box.bottom + 1; }).length;
    return { visible, total: rows.length, thumb: rows[0]?.querySelector(".search-thumb").getBoundingClientRect().width, ui: Number(getComputedStyle(document.documentElement).getPropertyValue("--ui")) };
  });
  check("7-8 full results show at once on a 16-inch screen, pictures 64 px times the UI scale", fit.visible >= 7 && fit.visible <= 8 && Math.abs(fit.thumb - 64 * fit.ui) < 0.5, JSON.stringify(fit));
  await shot("09-search-16inch");
  await page.keyboard.press("Escape");
  await page.setViewport({ width: 1440, height: 900 });
  await sleep(800);

  // 9. P hides and shows the places ---------------------------------------------------------
  await page.keyboard.press("KeyP");
  await sleep(500);
  const hidden = await page.evaluate(() => window.gausswalk.poi.markerCount > 0 && !window.gausswalk.poi.placesVisible);
  await shot("10-places-hidden");
  await page.keyboard.press("KeyP");
  await sleep(300);
  check("P hides and shows the place labels", hidden && (await page.evaluate(() => window.gausswalk.poi.placesVisible)));

  // 10. + adds a place at the next click; it is saved to pois.json ------------------------------
  const countBefore = await page.evaluate(() => window.gausswalk.poi.searchRows("", 999).filter((r) => r.type === "poi").length);
  await page.keyboard.down("Shift");
  await page.keyboard.press("Equal");
  await page.keyboard.up("Shift");
  await sleep(500);
  const hud = await page.evaluate(() => { const h = document.querySelector(".add-hud"); const r = h.getBoundingClientRect(); return { open: h.classList.contains("open"), text: h.textContent, left: r.left, bottom: innerHeight - r.bottom, blur: getComputedStyle(h).backdropFilter }; });
  check("+ shows the bottom-left HUD (above the bottom bar) asking for a click", hud.open && /Click anywhere/.test(hud.text) && hud.left < 40 && hud.bottom < 140 && /blur/.test(hud.blur), JSON.stringify(hud));
  await shot("11-add-hud");
  await page.mouse.click(720, 560);
  await sleep(800);
  const naming = await page.evaluate(() => document.activeElement?.classList.contains("add-hud-input"));
  check("a click on the scene asks for the name", naming);
  const label = `Gausswalk check ${Date.now() % 100000}`;
  await page.keyboard.type(label);
  await page.keyboard.press("Enter");
  await sleep(2000);
  await shot("12-added");
  const added = await page.evaluate((l) => ({ text: document.querySelector(".add-hud").textContent, hit: window.gausswalk.poi.searchRows(l, 3)[0] }), label);
  const file = existsSync(poisPath) ? JSON.parse(readFileSync(poisPath, "utf8")) : null;
  const saved = file?.pois.find((p) => p.label === label);
  check("the new place is in the scene's pois.json, with a splat picture", !!saved && saved.kind === "manual" && !!saved.thumbnail && existsSync(`${ASSETS}${SCENE}/${saved.thumbnail}`) && /pois\.json/.test(added.text), saved ? saved.id : added.text);
  check("the new place is searchable, with its picture", added.hit?.label === label && !!added.hit?.thumbnailUrl, JSON.stringify(added.hit));
  if (saved) {
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector("#loader.done", { timeout: 600000 });
    await page.waitForFunction(() => window.gausswalk.poi.markerCount > 0, { timeout: 60000 });
    const reloaded = await page.evaluate((id) => ({ count: window.gausswalk.poi.searchRows("", 999).filter((r) => r.type === "poi").length, found: !!window.gausswalk.poi.baseKit?.get(id) }), saved.id);
    check("after a reload the place comes from the file (not browser storage)", reloaded.found && reloaded.count === countBefore + 1, JSON.stringify(reloaded));
    const removed = await page.evaluate(async (id, scene) => (await fetch(`/api/pois/${scene}/${encodeURIComponent(id)}`, { method: "DELETE" })).json(), saved.id, SCENE);
    check("the check's place is removed again", removed.removed === true);
  }

  // 11. C: follow the capture path in the full view ---------------------------------------------
  await page.mouse.move(720, 500);
  await sleep(4000);
  const bar = await page.evaluate(() => { const b = document.getElementById("path-bar").getBoundingClientRect(); return { width: b.width, text: document.getElementById("path-bar").textContent, segments: document.querySelectorAll(".path-segment").length }; });
  const pathKey = "C";
  check("the bottom bar spans the window, with no mode button and no stop counter", bar.width >= 1439 && !/Follow path|\d+\/\d+/.test(bar.text.replace(/\d+:\d+ \/ \d+:\d+/, "")) && bar.segments >= 2, JSON.stringify(bar));
  await page.keyboard.press("KeyC");
  await sleep(2000);
  const path = await player();
  const onPath = await page.evaluate(() => {
    const g = window.gausswalk;
    return g.viewer.camera.fov;
  });
  check(`C (pill key "${pathKey}") starts following the path, playing, in the full view (no narrowed field of view)`, pathKey === "C" && path.active && path.playing && path.attached && Math.abs(onPath - 62) < 0.5, JSON.stringify({ ...path, fov: onPath }));
  check("the path has stops", path.stops >= 2, `${path.stops} stops`);
  await shot("13-follow-path");
  const beforeNext = await player();
  await page.keyboard.press("ArrowRight");
  await sleep(1200);
  const afterNext = await player();
  check("→ while playing jumps to the next stop and keeps playing", afterNext.index === beforeNext.index + 1 && afterNext.playing, `${beforeNext.index} -> ${afterNext.index}`);
  await shot("14-follow-path-next");
  await page.keyboard.press("ArrowLeft");
  await sleep(400);
  const afterPrev = await player();
  check("← while playing goes back to the start of the stop", afterPrev.index <= afterNext.index && afterPrev.t < afterNext.t, `${afterNext.t.toFixed(1)} -> ${afterPrev.t.toFixed(1)}`);
  await page.keyboard.press("Space");
  await sleep(400);
  const paused = await player();
  before = await camera();
  await holdKey("ArrowLeft", 300);
  after = await camera();
  const pausedAfter = await player();
  check("paused, ← turns the camera (ours) and does not jump", !paused.playing && angle(after.yaw - before.yaw) > 0.3 && Math.abs(pausedAfter.t - paused.t) < 1e-6, angle(after.yaw - before.yaw).toFixed(3));
  await page.keyboard.press("Space");
  await sleep(1500);
  const resumed = await player();
  check("Space eases back onto the path and plays", resumed.playing && resumed.attached);
  before = await camera();
  await page.mouse.move(720, 450);
  await page.mouse.down();
  await page.mouse.move(800, 450, { steps: 5 });
  await page.mouse.up();
  await sleep(500);
  const dragged = await player();
  check("a drag while playing pauses and lets you look around", !dragged.playing && !dragged.attached && dragged.active);
  await page.keyboard.press("KeyC");
  await sleep(300);
  check("C again leaves follow-path mode", !(await player()).active);

  // 12. Walk to: the picker shows results like the search (picture, name, room), smaller ------
  await page.evaluate(() => document.querySelector(".card-route")?.classList.remove("folded"));
  await page.click("#route-search");
  await page.keyboard.type(SCENE === "corridor" ? "elevator" : "cabinet");
  await sleep(700);
  const picks = await page.evaluate(() => [...document.querySelectorAll(".route-result")].map((b) => ({ id: b.dataset.id, label: b.querySelector(".route-result-label").textContent, caption: b.querySelector(".route-result-caption").textContent, picture: b.querySelector("img")?.naturalWidth ?? 0, height: b.getBoundingClientRect().height })));
  check("Walk to lists matches with a picture, name and room, smaller than the search rows", picks.length > 0 && picks.every((r) => r.picture > 0 && r.caption && r.height < 74), JSON.stringify(picks.slice(0, 2)));
  await shot("15-walk-to-picker");
  await page.click(`.route-result[data-id="${picks[0].id}"]`);
  await sleep(1500);
  const route = await page.evaluate(() => ({ summary: document.getElementById("route-summary").textContent, routeOnPlan: (() => { const c = document.getElementById("minimap"); const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] > 230 && d[i + 1] > 100 && d[i + 1] < 140 && d[i + 2] < 100) n++; return n; })() }));
  check("choosing it plans a route, drawn in the route colour on the plan", /m/.test(route.summary) && route.routeOnPlan > 30, JSON.stringify(route));
  await shot("16-walk-to-route");

  // 13. Window sizes: the interface scales down to 800 × 600; below that a desktop-only screen ---
  for (const [w, h, shown] of [[1920, 1080, false], [1280, 720, false], [800, 600, false], [799, 600, true], [1000, 599, true]]) {
    await page.setViewport({ width: w, height: h });
    await sleep(700);
    const state = await page.evaluate(() => ({ desktopOnly: getComputedStyle(document.getElementById("desktop-only")).display !== "none", ui: getComputedStyle(document.documentElement).getPropertyValue("--ui"), scroll: document.documentElement.scrollWidth }));
    check(`${w} × ${h}: ${shown ? "desktop-only screen" : "viewer"}`, state.desktopOnly === shown && state.scroll <= w, JSON.stringify(state));
    await shot(`17-size-${w}x${h}`);
  }
  await page.setViewport({ width: 1440, height: 900 });
} finally {
  // Leave pois.json as it was.
  if (poisBefore === null) rmSync(poisPath, { force: true });
  else writeFileSync(poisPath, poisBefore);
  const errors = log.filter((l) => /^(error|pageerror)/.test(l));
  if (errors.length) console.log("browser errors:\n" + errors.join("\n"));
  await browser.close();
}

console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);
