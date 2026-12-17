// Browser check of "Walk there" from capture poses (by default the start of the video and the
// stage of Final capture) to a few places, in real Chrome on the GPU.
//
//   npx vite --port 5231 &
//   env -u DISPLAY PORT=5231 node tests/browser/stage-walk-check.mjs <scene-id> <out-dir> [t,t,...] [poi,poi,...]
//
// Needs puppeteer-core: PUPPETEER_CORE=<path to its folder>. It waits for the scene's mesh (the
// planner's levels, the collider, the sight lines), as a visitor sees the scene after loading.
// Then for each start (the capture camera at time t, in free fly, as after scrubbing the video)
// and place: the director plans and walks; the check waits for the walk to end and needs
// `nav:arrived` with no message in the Walk to card, and the camera's height above the local floor
// kept. A screenshot of each arrival goes to <out-dir>. Exits non-zero when a check fails.

import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const SCENE = process.argv[2] ?? "final_capture";
const OUT = resolve(process.argv[3] ?? "outputs/stage-walk");
const TIMES = (process.argv[4] ?? "0,100").split(",").map(Number);
const PLACES = (process.argv[5] ?? "poi-00004,poi-00003,poi-00006").split(",");
const PORT = process.env.PORT ?? "5231";
const puppeteer = createRequire(import.meta.url)(process.env.PUPPETEER_CORE ?? "/home/utkarsh/r2-wt/viewer-app/node_modules/puppeteer-core");
mkdirSync(OUT, { recursive: true });

const browser = await puppeteer.launch({
  executablePath: "/usr/bin/google-chrome",
  headless: true,
  args: ["--no-sandbox", "--ignore-gpu-blocklist", "--use-angle=vulkan", "--enable-features=Vulkan"],
  protocolTimeout: 1800000,
  defaultViewport: { width: 1280, height: 800 },
});
const page = await browser.newPage();
const log = [];
page.on("console", (m) => log.push(`${m.type()}: ${m.text()}`));
page.on("pageerror", (e) => log.push(`pageerror: ${e.message}`));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(name, ok, detail = "") {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name} ${detail}`);
}

await page.goto(`http://127.0.0.1:${PORT}/#${SCENE}`, { waitUntil: "domcontentloaded", timeout: 0 });
await page.waitForFunction(() => window.gausswalk?.director?.kit && document.querySelectorAll("#route-select option").length > 1, { timeout: 1800000, polling: 500 });
await page.waitForFunction(() => !!window.gausswalk.director.meshClear && !!window.gausswalk.director.sight, { timeout: 1800000, polling: 500 });
console.log(`scene loaded; ${log.filter((l) => /collider|survey/.test(l)).join(" | ")}`);

const state = () =>
  page.evaluate(() => {
    const g = window.gausswalk, d = g.director, c = g.viewer.camera, kit = d.kit;
    const message = document.querySelector("#route-message");
    const xy = kit.floorFromViewerPoint([c.position.x, c.position.y, c.position.z]);
    return {
      walking: d.isWalking,
      contacts: d.contacts,
      message: message && !message.hidden ? message.textContent : null,
      xy: xy.map((v) => +v.toFixed(2)),
      // Height above the local floor the walk keeps (src/nav/floor-walker.ts), metres.
      aboveFloor: (c.position.y - g.controls.area.floorAt(c.position.x, c.position.z)) / kit.viewerUnitsPerMetre,
    };
  });

for (const t of TIMES) {
  for (const id of PLACES) {
    await page.evaluate((t) => {
      const g = window.gausswalk;
      g.director.clear();
      const s = g.player.track.sample(t);
      g.viewer.camera.position.copy(s.position);
      g.viewer.camera.quaternion.copy(s.quaternion);
      g.controls.syncFromCamera();
    }, t);
    await sleep(500);
    const before = await state();
    const planned = await page.evaluate((id) => {
      window.__arrived = null;
      window.addEventListener("nav:arrived", (e) => (window.__arrived = e.detail), { once: true });
      return window.gausswalk.director.goTo(id);
    }, id);
    const started = Date.now();
    let now = await state();
    let drift = 0;
    while (planned && now.walking && Date.now() - started < 600000) {
      await sleep(400);
      now = await state();
      if (now.walking) drift = Math.max(drift, Math.abs(now.aboveFloor - before.aboveFloor));
    }
    const arrived = await page.evaluate(() => window.__arrived);
    const label = await page.evaluate((id) => window.gausswalk.director.kit.get(id).label, id);
    check(`t=${t} -> ${label} (${id}): planned, walked and arrived`, planned && arrived?.id === id && !now.message, `from ${before.xy} to ${now.xy}; ${now.contacts} contacts; ${((Date.now() - started) / 1000).toFixed(0)} s${now.message ? `; message: ${now.message}` : ""}`);
    check(`t=${t} -> ${id}: the camera's height above the floor kept`, drift < 0.1, `${drift.toFixed(3)} m`);
    const path = `${OUT}/${SCENE}-t${t}-${id}.png`;
    await page.screenshot({ path });
    console.log(`saved ${path}`);
  }
}

check("no page errors", !log.some((l) => l.startsWith("pageerror")), log.filter((l) => l.startsWith("pageerror")).slice(0, 3).join(" | "));
await browser.close();
console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);
