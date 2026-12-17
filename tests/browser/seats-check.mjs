// Browser check: free fly with the keyboard between the seat rows of a tiered scene (by default
// Final capture), in real Chrome on the GPU.
//
//   npx vite --port 5231 &
//   env -u DISPLAY PORT=5231 node tests/browser/seats-check.mjs <scene-id> <out-dir>
//
// Needs puppeteer-core: PUPPETEER_CORE=<path to its folder>. Waits for the collider, then for each
// row (a point on its tread and its heading, floor frame): stands the camera there at eye height,
// faces along the row and holds W; the camera must get most of the way along (the collider lets
// the body through between the rows). Then holds W along the planned route from the top tier
// down to the floor. Screenshots of the camera between the rows go to <out-dir>. Exits non-zero
// when a check fails.

import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const SCENE = process.argv[2] ?? "final_capture";
const OUT = resolve(process.argv[3] ?? "outputs/seats");
const PORT = process.env.PORT ?? "5231";
const ROWS = [[0.36, 0.25, 207], [2.07, -3.09, 27], [1.23, -1.45, 207], [0.8, -0.6, 27]];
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
await page.waitForFunction(() => window.gausswalk?.director?.kit && !!window.gausswalk.director.meshClear, { timeout: 1800000, polling: 500 });
console.log(`scene loaded; ${log.filter((l) => /collider/.test(l)).join(" | ")}`);
// The splat may still be streaming (headless can take long): show the scene's mesh, the geometry
// the collider uses, so the screenshots show where the camera stands; hide the loading screen.
await page.evaluate(async () => {
  document.querySelector("#loader")?.style.setProperty("display", "none");
  await window.gausswalk.poi.meshReveal.setOn(true).catch(() => {});
});
await sleep(4000);
await page.mouse.click(640, 400); // focus the view for the keys
await page.keyboard.press("Escape");

/** Stand at floor point (x, y), eye height above the local floor, facing floor heading `deg`. */
const stand = (x, y, deg) =>
  page.evaluate(
    ([x, y, deg]) => {
      const g = window.gausswalk, kit = g.director.kit, c = g.viewer.camera;
      g.director.clear();
      const p = kit.frames.floorToViewer([x, y, 0]);
      c.position.set(p[0], g.controls.area.floorAt(p[0], p[2]) + kit.eyeHeight(), p[2]);
      c.quaternion.setFromEuler(new g.THREE.Euler(0, kit.yawFromHeading((deg * Math.PI) / 180), 0, "YXZ"));
      g.controls.syncFromCamera();
    },
    [x, y, deg],
  );
const where = () => page.evaluate(() => { const g = window.gausswalk, c = g.viewer.camera; return g.director.kit.floorFromViewerPoint([c.position.x, c.position.y, c.position.z]); });
const hold = async (key, ms) => {
  await page.keyboard.down(key);
  await sleep(ms);
  await page.keyboard.up(key);
  await sleep(400);
};

for (const [x, y, deg] of ROWS) {
  await stand(x, y, deg);
  await sleep(600);
  const start = await where();
  // Hold W until the camera has gone 1.5 m along the row or stops moving.
  let last = start, along = 0;
  for (let k = 0; k < 12; k++) {
    await hold("KeyW", 500);
    const now = await where();
    along = (now[0] - start[0]) * Math.cos((deg * Math.PI) / 180) + (now[1] - start[1]) * Math.sin((deg * Math.PI) / 180);
    if (along >= 1.5 || Math.hypot(now[0] - last[0], now[1] - last[1]) < 0.02) break;
    last = now;
  }
  check(`along the row from (${x}, ${y}) at ${deg} deg`, along >= 1.5, `${along.toFixed(2)} m`);
  const path = `${OUT}/${SCENE}-row-${x}_${y}_${deg}.png`;
  await page.screenshot({ path });
  console.log(`saved ${path}`);
}

// Down from the top tier along the planned route, facing each leg and holding W.
const legs = await page.evaluate(() => {
  const g = window.gausswalk, d = g.director, kit = d.kit, c = g.viewer.camera;
  const start = kit.floorFromViewerPoint([c.position.x, c.position.y, c.position.z]);
  const floor = kit.floorFromViewerPoint(g.player.track.sample(0).position.toArray());
  const plan = d.planner.plan([2.4, -3.7], floor);
  return plan.found ? plan.polyline : null;
});
check("a route from the top tier to the floor", !!legs);
if (legs) {
  await stand(legs[0][0], legs[0][1], 0);
  for (let i = 1; i < legs.length; i++) {
    for (let k = 0; k < 40; k++) {
      const here = await where();
      const left = Math.hypot(legs[i][0] - here[0], legs[i][1] - here[1]);
      if (left < 0.2) break;
      await page.evaluate(([dx, dy]) => {
        const g = window.gausswalk, kit = g.director.kit;
        g.viewer.camera.quaternion.setFromEuler(new g.THREE.Euler(0, kit.yawFromHeading(Math.atan2(dy, dx)), 0, "YXZ"));
        g.controls.syncFromCamera();
      }, [legs[i][0] - here[0], legs[i][1] - here[1]]);
      await hold("KeyW", Math.min(400, 120 + left * 250));
    }
  }
  const end = await where();
  const last = legs[legs.length - 1];
  check("free fly down the tiers to the floor", Math.hypot(end[0] - last[0], end[1] - last[1]) < 0.5, `ended ${end.map((v) => v.toFixed(2))}, ${Math.hypot(end[0] - last[0], end[1] - last[1]).toFixed(2)} m from the floor point`);
  const path = `${OUT}/${SCENE}-down-the-tiers.png`;
  await page.screenshot({ path });
  console.log(`saved ${path}`);
}

check("no page errors", !log.some((l) => l.startsWith("pageerror")), log.filter((l) => l.startsWith("pageerror")).slice(0, 3).join(" | "));
await browser.close();
console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);
