// POI tags against the photos they came from: for some POIs of a scene, the page at the capture
// pose (and field of view) of one frame that detected it, only its tag shown, the interface hidden.
// tools/poi_tag_sheet.py then puts the photo (with the model's boxes) next to it.
//
//   PORT=4190 node tests/browser/poi-tags.mjs <scene-id> <out dir> [count]
//
// Writes <out>/<poi id>.png (square, the frame's view) and <out>/tags.json (POI, frame, label).
// Camera poses are set through the page's test handle so they match the capture exactly.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const SCENE = process.argv[2] ?? "corridor";
const OUT = resolve(process.argv[3] ?? "outputs/poi_tags");
const COUNT = Number(process.argv[4] ?? 8);
const PORT = process.env.PORT ?? "4190";
const puppeteer = createRequire(import.meta.url)(process.env.PUPPETEER_CORE ?? "/home/utkarsh/r2-wt/viewer-app/node_modules/puppeteer-core");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assets = new URL(`../../build/assets/${SCENE}/`, import.meta.url);
const pois = JSON.parse(readFileSync(new URL("pois.json", assets), "utf8")).pois;
const frames = JSON.parse(readFileSync(new URL("poses.json", assets), "utf8")).frames;
mkdirSync(OUT, { recursive: true });

// The best-supported POI of each category first, then the next best, until COUNT.
const byCategory = new Map();
for (const p of [...pois].sort((a, b) => (b.detections ?? 0) - (a.detections ?? 0))) {
  if (!byCategory.has(p.category)) byCategory.set(p.category, []);
  byCategory.get(p.category).push(p);
}
const chosen = [];
for (let round = 0; chosen.length < COUNT && round < 50; round++) {
  for (const list of byCategory.values()) if (list[round] && chosen.length < COUNT) chosen.push(list[round]);
}

const browser = await puppeteer.launch({
  executablePath: "/usr/bin/google-chrome",
  headless: true,
  args: ["--no-sandbox", "--ignore-gpu-blocklist", "--use-angle=vulkan", "--enable-features=Vulkan"],
  defaultViewport: { width: 1440, height: 900 },
});
const page = await browser.newPage();
await page.goto(`http://localhost:${PORT}/${process.env.QUERY ?? ""}#${SCENE}`, { waitUntil: "domcontentloaded" });
await page.waitForSelector("#loader.done", { timeout: 600000 });
await page.waitForFunction(() => window.gausswalk.poi.markerCount > 0, { timeout: 120000 });
await sleep(3000);
await page.addStyleTag({ content: "body * { visibility: hidden !important; } #viewport, #viewport > canvas, .aholo-layer, .aholo-layer * { visibility: visible !important; }" });

const records = [];
for (const poi of chosen) {
  const name = poi.frames[Math.floor(poi.frames.length / 2)];
  const frame = frames.find((f) => f.name === name);
  if (!frame) continue;
  await page.evaluate((frame, id) => {
    const { viewer, controls, director, player, poi } = window.gausswalk;
    poi.markers?.setVisibleIds([id]); // only this POI's tag (test handle)
    director.stop();
    if (player.active) player.exit();
    controls.enabled = false;
    window.__fov = frame.fov;
    if (!window.__fovHook) {
      window.__fovHook = true;
      viewer.onFrame(() => {
        viewer.camera.fov = window.__fov;
        viewer.camera.updateProjectionMatrix();
      });
    }
    viewer.camera.position.fromArray(frame.p);
    viewer.camera.quaternion.fromArray(frame.q);
    viewer.camera.updateMatrixWorld(true);
  }, frame, poi.id);
  await sleep(2500);
  const side = Math.round(900 * Math.min(1, frame.aspect));
  await page.screenshot({ path: `${OUT}/${poi.id}.png`, clip: { x: Math.round((1440 - side) / 2), y: 0, width: side, height: 900 } });
  records.push({ id: poi.id, label: poi.label, category: poi.category, frame: name, detections: poi.detections, centre_m: poi.centre_m });
}
writeFileSync(`${OUT}/tags.json`, JSON.stringify(records, null, 1));
console.log(`wrote ${records.length} tag views to ${OUT}`);
await browser.close();
