// Browser check of directions mode (src/nav/director.ts, directions-hud.ts) in real Chrome
// (software WebGL via SwiftShader, so frames are slow).
//
//   npx vite --port 5199 &
//   PORT=5199 node tests/browser/directions-check.mjs <scene-id> <out-dir> [--app]      # GPU=1: real GPU (Vulkan)
//
// Needs puppeteer-core: PUPPETEER_CORE=<path to its folder>. Steps: plan a route from the Walk to
// card and ask for directions; the camera must not move; walk forward with W and turn with a
// mouse drag: the HUD's distance falls, its arrow turns and the route is planned again from
// where the camera stands; "Walk me there" walks, a key stops it and directions come back; the
// visitor arriving on foot shows the arrival line; Esc ends directions. It also times re-plans
// and "Walk there". It goes on once the navigation data and the mesh are in, also while the splat
// still streams (headless can take long); the plan's menu needs the plan card, shown with the splat.
// --app checks the phone layout (?app=1, 390 × 844). Exits non-zero when a check fails.

import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const SCENE = process.argv[2] ?? "house";
const OUT = resolve(process.argv[3] ?? "outputs/directions");
const APP = process.argv.includes("--app");
const PORT = process.env.PORT ?? "5199";
const puppeteer = createRequire(import.meta.url)(process.env.PUPPETEER_CORE ?? "/home/utkarsh/r2-wt/viewer-app/node_modules/puppeteer-core");
mkdirSync(OUT, { recursive: true });

const size = APP ? { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 1 } : { width: 1280, height: 800 };
const browser = await puppeteer.launch({
  executablePath: "/usr/bin/google-chrome",
  headless: true,
  args: ["--no-sandbox", "--ignore-gpu-blocklist", ...(process.env.GPU ? ["--use-angle=vulkan", "--enable-features=Vulkan"] : ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"])],
  protocolTimeout: 1800000,
  defaultViewport: size,
});
const page = await browser.newPage();
const log = [];
page.on("console", (m) => log.push(`${m.type()}: ${m.text()}`));
page.on("pageerror", (e) => log.push(`pageerror: ${e.message}`));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tag = APP ? "app" : "desktop";
const shot = async (name) => {
  const path = `${OUT}/${SCENE}-${tag}-${name}.png`;
  await page.screenshot({ path });
  console.log(`saved ${path}`);
};
let failures = 0;
function check(name, ok, detail = "") {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name} ${detail}`);
}
/** Wait until `fn` (run in the page) is truthy, or `ms` passes. */
const until = (fn, ms, arg) => page.waitForFunction(fn, { timeout: ms, polling: 250 }, arg).then(() => true, () => false);

const hud = () =>
  page.evaluate(() => {
    const root = document.querySelector(".directions-hud");
    const g = window.gausswalk, d = g.director, c = g.viewer.camera;
    return {
      shown: !document.querySelector(".directions-dock").hidden,
      state: root?.dataset.state,
      instruction: root?.querySelector(".directions-instruction").textContent,
      place: root?.querySelector(".directions-place").textContent,
      distance: root?.querySelector(".directions-distance").textContent,
      time: root?.querySelector(".directions-time").textContent,
      arrow: root?.querySelector(".directions-arrow").style.transform,
      live: root?.querySelector("[aria-live]").textContent,
      walkButton: root?.querySelector(".directions-button.primary").textContent,
      summaryLive: document.querySelector("#route-summary").getAttribute("aria-live"),
      guiding: d.isGuiding,
      walking: d.isWalking,
      start: d.plan ? d.plan.polyline[0].map((v) => +v.toFixed(3)) : null,
      camera: [c.position.x, c.position.y, c.position.z, c.quaternion.x, c.quaternion.y, c.quaternion.z, c.quaternion.w],
    };
  });
const metres = (text) => Number(String(text).match(/([\d.]+) m/)?.[1] ?? NaN);
const angle = (transform) => Number(String(transform).match(/rotate\((-?[\d.]+)deg\)/)?.[1] ?? NaN);

const key = async (code, ms) => {
  await page.keyboard.down(code);
  await sleep(ms);
  await page.keyboard.up(code);
};

await page.goto(`http://127.0.0.1:${PORT}/${APP ? "?app=1" : ""}#${SCENE}`, { waitUntil: "domcontentloaded", timeout: 0 });
// The splat can take long to stream headless; the checks need the navigation data and the mesh.
await page.waitForFunction(() => document.querySelector("#loader.done") || (window.gausswalk?.director?.kit && window.gausswalk.director.meshClear), { timeout: 1800000, polling: 500 });
// The plan (minimap) card only comes up once the splat is in: without it the plan's menu is not checked.
const splatLoaded = await page.evaluate(() => !!document.querySelector("#loader.done"));
await page.evaluate(() => document.querySelector("#loader:not(.done)")?.style.setProperty("display", "none"));
await until(() => document.querySelectorAll("#route-select option").length > 1, 60000);
await sleep(3000);
console.log("scene loaded");

// A destination a few metres away, with a route, and its route planned in the Walk to card.
const chosen = await page.evaluate(() => {
  const g = window.gausswalk, d = g.director;
  const select = document.querySelector("#route-select");
  const options = [...select.options].filter((o) => o.value);
  // The place whose route is closest to 10 m long: long enough that the walk below is still
  // under way when it is stopped (at 1.2 m/s it needs over 8 s).
  let best = null;
  for (const option of options) {
    if (!d.planPath(option.value)) continue;
    const length = d.plan.length_m;
    if (!best || Math.abs(length - 10) < Math.abs(best.length - 10)) best = { id: option.value, label: option.textContent, length };
  }
  d.clear();
  select.value = best.id;
  select.dispatchEvent(new Event("change"));
  return best;
});
console.log(`destination: ${chosen.label} (${chosen.id}), ${chosen.length.toFixed(1)} m`);
await sleep(1500);

// Ask for directions from the Walk to card: nothing moves the camera.
const before = await hud();
if (APP) await page.evaluate(() => window.dispatchEvent(new CustomEvent("nav:go", { detail: { id: document.querySelector("#route-select").value, mode: "guide" } })));
else await page.evaluate(() => document.querySelector("#route-guide").click());
await sleep(2500);
const guiding = await hud();
check("directions start: HUD shown, guiding, not walking", guiding.shown && guiding.guiding && !guiding.walking, JSON.stringify({ state: guiding.state, instruction: guiding.instruction }));
check("the camera did not move", before.camera.every((v, i) => Math.abs(v - guiding.camera[i]) < 1e-9));
check("the HUD names the place", guiding.place.startsWith(chosen.label), guiding.place);
check("distance and time shown", Number.isFinite(metres(guiding.distance)) && /about/.test(guiding.time), `${guiding.distance} ${guiding.time}`);
check("the instruction is in words and announced without its distance", guiding.instruction.length > 3 && !/\d/.test(guiding.live), `"${guiding.instruction}" / live "${guiding.live}"`);
check("the card's summary is not read out while the route follows the visitor", before.summaryLive === "polite" && guiding.summaryLive === "off", `${before.summaryLive} -> ${guiding.summaryLive}`);
if (!APP) check("the Walk to card offers End directions", (await page.$eval("#route-guide", (b) => b.textContent)) === "End directions");
await shot("1-directions");

// Still: the director leaves the camera alone over time.
await sleep(2000);
const still = await hud();
check("guiding keeps the camera still with no input", guiding.camera.every((v, i) => Math.abs(v - still.camera[i]) < 1e-9));

// Turn the camera: the arrow turns with it. Face along the route first (yaw from its heading).
await page.evaluate(() => {
  const g = window.gausswalk, d = g.director, kit = d.kit, plan = d.plan;
  const [a, b] = [plan.polyline[0], plan.polyline[1]];
  const yaw = kit.yawFromHeading(Math.atan2(b[1] - a[1], b[0] - a[0]));
  g.viewer.camera.quaternion.setFromEuler(new g.THREE.Euler(0, yaw, 0, "YXZ"));
  g.controls.syncFromCamera();
});
await sleep(1500);
const facing = await hud();
if (APP) {
  // A one-finger drag on the view turns the camera.
  const touch = async (dx) => {
    const cdp = await page.createCDPSession();
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 195, y: 420 }] });
    for (let i = 1; i <= 8; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 195 + (dx * i) / 8, y: 420 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  };
  await touch(160);
} else {
  await page.mouse.move(640, 420);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(640 + i * 30, 420);
  await page.mouse.up();
}
await sleep(2500);
const turned = await hud();
console.log(`arrow facing the route ${facing.arrow}, after the turn ${turned.arrow}; ${facing.instruction} -> ${turned.instruction}`);
check("the arrow turns when the camera turns", Math.abs(angle(turned.arrow) - angle(facing.arrow)) > 10, `${facing.arrow} -> ${turned.arrow}`);
await shot("2-turned");

// Walk the route with W as a visitor following it would: face along it, a short walk, and again
// (the route is planned again from where the camera stands, so its first leg is the way on; one
// long walk straight ahead would overshoot a corner a few metres on). The distance falls and the
// route starts where the camera is.
const faceRoute = () =>
  page.evaluate(() => {
    const g = window.gausswalk, d = g.director, kit = d.kit, plan = d.plan;
    const [a, b] = [plan.polyline[0], plan.polyline[1]];
    g.viewer.camera.quaternion.setFromEuler(new g.THREE.Euler(0, kit.yawFromHeading(Math.atan2(b[1] - a[1], b[0] - a[0])), 0, "YXZ"));
    g.controls.syncFromCamera();
  });
await faceRoute();
await sleep(1500);
const ready = await hud();
for (let leg = 0; leg < 4; leg++) {
  await key("KeyW", 600);
  await sleep(900);
  const now = await hud();
  if (!now.guiding || metres(now.distance) < metres(ready.distance) - 1.5) break;
  await faceRoute();
}
await sleep(1500);
const walked = await hud();
const cameraMoved = Math.hypot(walked.camera[0] - ready.camera[0], walked.camera[2] - ready.camera[2]);
console.log(`after walking: ${ready.distance} -> ${walked.distance}; route start ${ready.start} -> ${walked.start}; camera moved ${cameraMoved.toFixed(3)} viewer units`);
check("the visitor moved", cameraMoved > 0.05);
check("the remaining distance fell", metres(walked.distance) < metres(ready.distance), `${ready.distance} -> ${walked.distance}`);
check("the route was planned again from where the camera stands", JSON.stringify(walked.start) !== JSON.stringify(ready.start), `${ready.start} -> ${walked.start}`);
check("the camera height is the visitor's, not the director's", Math.abs(walked.camera[1] - ready.camera[1]) < 0.05, `${ready.camera[1].toFixed(3)} -> ${walked.camera[1].toFixed(3)}`);
await shot("3-walked");

// Re-plan cost: the follow plan (to the stop) and the whole chain, timed in the page.
const timing = await page.evaluate(() => {
  const d = window.gausswalk.director, kit = d.kit, c = window.gausswalk.viewer.camera.position;
  const here = kit.floorFromViewerPoint([c.x, c.y, c.z]);
  const from = kit.nearestWalkable(here, 1.5)?.xy;
  const runs = 30;
  let t = performance.now();
  for (let i = 0; i < runs; i++) d.planToStop(d.plan, from);
  const follow = (performance.now() - t) / runs;
  t = performance.now();
  d.planExhaustive(d.destination, null);
  const chain = performance.now() - t;
  return { follow, chain, cells: kit.grid.nx * kit.grid.ny, lastReplanMs: d.lastReplanMs };
});
console.log(`re-plan to the stop: ${timing.follow.toFixed(2)} ms; whole chain from scratch: ${timing.chain.toFixed(1)} ms; grid ${timing.cells} cells; last re-plan ${timing.lastReplanMs.toFixed(2)} ms`);

// "Walk me there" walks; a key press stops the walk and directions come back. The rest of the
// route is checked to be long enough for the walk to be under way when the key is pressed.
const leftM = metres((await hud()).distance);
check("enough route left to stop the walk part-way", leftM > 3, `${leftM} m`);
await page.evaluate(() => document.querySelector(".directions-button.primary").click());
await sleep(1200);
const walkingState = await hud();
check("Walk me there starts the guided walk, directions stay on", walkingState.walking && walkingState.guiding && walkingState.walkButton === "Stop walking", JSON.stringify({ walking: walkingState.walking, button: walkingState.walkButton }));
await shot("4-walking");
await key("KeyS", 60);
await sleep(1500);
const stopped = await hud();
check("a key stops the walk and directions come back", !stopped.walking && stopped.guiding && stopped.shown && stopped.walkButton === "Walk me there", JSON.stringify({ walking: stopped.walking, guiding: stopped.guiding, button: stopped.walkButton }));

// Arriving on foot: put the camera next to the stop; the next re-plan arrives.
await page.evaluate(() => {
  const g = window.gausswalk, d = g.director, kit = d.kit, plan = d.plan, c = g.viewer.camera;
  const stop = plan.polyline[plan.polyline.length - 1];
  const p = kit.floorToViewer([stop[0], stop[1], 0]);
  c.position.set(p[0], p[1] + kit.eyeHeight(), p[2]);
  g.controls.syncFromCamera();
});
const arrived = await until(() => document.querySelector(".directions-hud")?.dataset.state === "arrived", 20000);
const arrival = await hud();
check("arriving on foot shows the arrival line and ends directions", arrived && !arrival.guiding && /You have arrived at/.test(arrival.instruction), arrival.instruction);
await shot("5-arrived");
const hidden = await until(() => document.querySelector(".directions-dock").hidden, 15000);
check("the arrival line hides by itself", hidden);

// Esc ends directions (desktop: keyboard).
if (!APP) {
  await page.evaluate(() => window.gausswalk.director.guideTo(document.querySelector("#route-select").value));
  await sleep(1500);
  check("directions again via the director", (await hud()).shown);
  await page.keyboard.press("Escape");
  await sleep(800);
  const ended = await hud();
  check("Esc ends directions and drops the route", !ended.shown && !ended.guiding && ended.start === null);

  // The plan's menu has three items and the keys still go round them.
  if (!splatLoaded) console.log("the splat is still loading: the plan's menu is not checked");
  else {
  const box = await page.$eval("#minimap", (c) => { const r = c.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
  await page.mouse.click(box.x, box.y);
  await sleep(800);
  const items = await page.$$eval(".plan-menu .plan-menu-item", (nodes) => nodes.map((n) => n.textContent));
  check("the plan's menu offers walk, directions and jump", items.length === 3 && /^Directions/.test(items[1]), JSON.stringify(items));
  await page.keyboard.press("ArrowDown");
  const active = await page.$eval(".plan-menu .active", (n) => n.textContent);
  check("↓ moves to the directions item", /^Directions/.test(active), active);
  await shot("6-plan-menu");
  await page.keyboard.press("Enter");
  await sleep(2500);
  const fromPlan = await hud();
  check("Directions from the plan's menu start directions (or say why there is no route)", fromPlan.guiding || (await page.$eval("#route-message", (n) => !n.hidden)), JSON.stringify({ guiding: fromPlan.guiding, instruction: fromPlan.instruction }));
  if (fromPlan.guiding) await shot("7-directions-from-plan");
  }
}

// "Walk there" answers at once: a label's "Walk to" (nav:go, goTo) plans once and walks; the
// card's "Walk there" right after the route was shown walks it without planning again.
const walkTiming = await page.evaluate((id) => {
  const d = window.gausswalk.director;
  d.clear();
  let t = performance.now();
  const planned = d.goTo(id);
  const goTo = performance.now() - t;
  const walking = d.isWalking;
  d.stop();
  d.clear();
  t = performance.now();
  d.planPath(id);
  const show = performance.now() - t;
  t = performance.now();
  document.querySelector("#route-walk").click();
  const walkThere = performance.now() - t;
  const walkingToo = d.isWalking;
  d.stop();
  d.clear();
  return { planned, goTo, walking, show, walkThere, walkingToo };
}, chosen.id);
console.log(`Walk to on a label: ${walkTiming.goTo.toFixed(0)} ms; showing the route: ${walkTiming.show.toFixed(0)} ms, then Walk there: ${walkTiming.walkThere.toFixed(0)} ms`);
check("Walk to plans and walks, Walk there walks the shown route", walkTiming.planned && walkTiming.walking && walkTiming.walkingToo, JSON.stringify(walkTiming));
check("Walk there after the route is shown does not plan again", walkTiming.walkThere < Math.max(50, walkTiming.show / 4), `${walkTiming.walkThere.toFixed(0)} ms vs ${walkTiming.show.toFixed(0)} ms`);

console.log(log.filter((l) => /error|exception/i.test(l)).slice(-10).join("\n"));
check("no page errors", !log.some((l) => l.startsWith("pageerror")));
await browser.close();
console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);
