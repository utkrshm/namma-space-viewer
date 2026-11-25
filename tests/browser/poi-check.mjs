// Browser check of POI tagging in real Chrome (software WebGL, so no GPU is used).
//
//   npm run build && npx vite preview --port 4175 &       # serves dist/ and build/assets/
//   node tests/browser/poi-check.mjs [scene-id] [out-dir]
//
// Needs puppeteer-core (not a dependency of this repo): PUPPETEER_CORE=<path to its folder>.
// Steps: open the scene, add a POI by clicking the splat and name it, reload and see it
// persist, search for it and fly to it, rename / move / delete a pipeline POI, export,
// reset, import. Screenshots and the exported file go to <out-dir>. Exits non-zero when a
// check fails. Software rendering is slow (about 0.3 frames per second), so it takes a while.

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const SCENE = process.argv[2] ?? "vyas-room-r2";
const OUT = resolve(process.argv[3] ?? "outputs/spacegen/r2/web_poi/screens");
const PAGE_URL = `http://localhost:4175/#${SCENE}`;
const puppeteer = createRequire(import.meta.url)(process.env.PUPPETEER_CORE ?? "/home/utkarsh/r2-wt/viewer-app/node_modules/puppeteer-core");
mkdirSync(OUT, { recursive: true });
for (const f of readdirSync(OUT)) if (f.endsWith("-pois.json")) rmSync(`${OUT}/${f}`);

const browser = await puppeteer.launch({
  executablePath: "/usr/bin/google-chrome",
  headless: true,
  args: ["--no-sandbox", "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "--window-size=1000,640"],
  protocolTimeout: 900000,
  defaultViewport: { width: 1000, height: 640 },
});
const page = await browser.newPage();
const log = [];
page.on("console", (m) => log.push(`${m.type()}: ${m.text()}`));
page.on("pageerror", (e) => log.push(`pageerror: ${e.message}`));
const client = await page.createCDPSession();
await client.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: OUT });

const shot = (name) => page.screenshot({ path: `${OUT}/${name}.png` });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name} ${detail}`);
}

async function open(reload = false) {
  // goto() to the same URL only changes the hash and does not reload, so use reload() for that.
  if (reload) await page.reload({ waitUntil: "domcontentloaded", timeout: 0 });
  else await page.goto(PAGE_URL, { waitUntil: "domcontentloaded", timeout: 0 });
  await page.waitForSelector("#loader.done", { timeout: 600000 });
  await page.waitForSelector(".poi-panel:not([hidden])", { timeout: 60000 });
  await sleep(1500);
}
const stored = () => page.evaluate((s) => JSON.parse(localStorage.getItem(`gausswalk.poi-edits.v1.${s}`) ?? "null"), SCENE);
const camera = () => page.evaluate(() => window.gausswalk.viewer.camera.position.toArray());
const clickText = (selector, text) =>
  page.evaluate((sel, t) => [...document.querySelectorAll(sel)].find((b) => b.textContent.startsWith(t)).click(), selector, text);
const clearSearch = () => page.evaluate(() => { const i = document.querySelector(".poi-search"); i.value = ""; i.dispatchEvent(new Event("input")); });
const search = async (q) => { await clearSearch(); await page.type(".poi-search", q); await sleep(500); };
async function waitFlight() {
  for (let i = 0; i < 400; i++) {
    if (!(await page.evaluate(() => window.gausswalk.poi.flying))) return;
    await sleep(2000);
  }
}
/** A screen point (page coordinates) where the splat raycast hits, searched on a grid. */
const surfacePoint = () => page.evaluate(() => {
  const { viewer } = window.gausswalk;
  const r = viewer.canvas.getBoundingClientRect();
  for (const fy of [0.6, 0.7, 0.5, 0.8, 0.4]) for (const fx of [0.6, 0.5, 0.7, 0.4, 0.8]) {
    const x = r.left + r.width * fx, y = r.top + r.height * fy;
    if (viewer.pick(x, y)) return { x, y };
  }
  return null;
});

await open();
await shot("01-scene-with-markers");
check("POI panel and plan are present", await page.evaluate(() => !!document.querySelector(".poi-panel") && !!document.querySelector("#minimap")));
const markerCount = await page.evaluate(() => window.gausswalk.poi.markerCount);
check("markers are drawn for the scene's POIs", markerCount > 0, `${markerCount} markers`);

// Add a POI by clicking the splat ---------------------------------------------
await page.click(".poi-tool-add");
const spot = await surfacePoint();
check("splat raycast finds a surface to click", !!spot);
await page.mouse.click(spot.x, spot.y);
await sleep(1500);
const naming = await page.$(".poi-card .poi-name:not([readonly])");
check("click on the splat placed a POI and asks for a name", !!naming, await page.$eval(".poi-status", (s) => s.textContent));
await shot("02-new-poi-asks-for-name");
if (naming) {
  await page.$eval(".poi-name", (i) => i.select());
  await page.keyboard.type("Study lamp");
  await page.keyboard.press("Enter");
}
await sleep(800);
let saved = await stored();
check("added POI is saved in localStorage", saved?.added?.[0]?.label === "Study lamp", JSON.stringify(saved?.added?.[0]?.centre_m));

// Reload ------------------------------------------------------------------
await page.evaluate(() => (window.__beforeReload = true));
await open(true);
check("the page really reloaded", (await page.evaluate(() => window.__beforeReload)) === undefined);
saved = await stored();
check("edits survive a reload", saved?.added?.[0]?.label === "Study lamp");
check("the added POI is drawn after reload", (await page.evaluate(() => window.gausswalk.poi.markerCount)) === markerCount + 1);
await shot("03-after-reload");

// Search and fly-to -----------------------------------------------------------
const before = await camera();
const t0 = Date.now();
await search("study lamp");
const found = await page.$$eval(".poi-result-label", (b) => b.map((x) => x.textContent));
check("the added POI is the first search result after reload", found[0] === "Study lamp", JSON.stringify(found));
await page.click(".poi-result");
await waitFlight();
const flightS = ((Date.now() - t0) / 1000).toFixed(0);
const fps = await page.evaluate(() => window.gausswalk.viewer.fps.toFixed(2));
const after = await camera();
const moved = Math.hypot(...after.map((v, i) => v - before[i]));
check("fly-to moved the camera", moved > 0.2, `moved ${moved.toFixed(2)} viewer units in ${flightS} s wall time at ${fps} fps (software GL)`);
check("card shows the POI", await page.$eval(".poi-card", (c) => !c.hidden && c.querySelector(".poi-name").value === "Study lamp"));
await sleep(3000);
await shot("04-flown-to-added-poi");

// Rename, move and delete a pipeline POI ------------------------------------
await search("bed");
const rows = await page.$$eval(".poi-result", (b) => b.map((x) => x.textContent));
check("search finds pipeline POIs by name and synonym", rows.length >= 2, JSON.stringify(rows));
await page.click(".poi-result");
await waitFlight();
const original = await page.$eval(".poi-name", (i) => i.value);
const hasPhoto = await page.$(".poi-thumb");
check("card of a pipeline POI shows its room and photo", !!hasPhoto && (await page.$eval(".poi-facts", (f) => f.textContent.includes("bedroom"))));
await clickText(".poi-actions button", "Rename");
await page.keyboard.type("Sleeping bed");
await page.keyboard.press("Enter");
await sleep(800);
saved = await stored();
const patch = Object.values(saved.changed)[0] ?? {};
check("renaming a pipeline POI saves a patch, not a copy", patch.label === "Sleeping bed" && Object.keys(saved.changed).length === 1, `was "${original}"`);

await clickText(".poi-actions button", "Move");
const target = await surfacePoint();
await page.mouse.click(target.x, target.y);
await sleep(1500);
saved = await stored();
check("moving a pipeline POI saves its new position", Array.isArray(Object.values(saved.changed)[0]?.centre_m));
await shot("05-renamed-and-moved");

await clickText(".poi-actions button", "Delete");
await sleep(600);
saved = await stored();
check("deleting a pipeline POI hides it (id kept for the backend)", saved.deleted.length === 1 && Object.keys(saved.changed).length === 0);

// Export, reset, import -------------------------------------------------------
await clickText(".poi-tools button", "Export");
await sleep(2000);
const files = readdirSync(OUT).filter((f) => f.endsWith("-pois.json"));
check("export wrote a JSON file", files.length === 1, files.join());
const exported = JSON.parse(readFileSync(`${OUT}/${files[0]}`, "utf8"));
check("export has the pois.json keys", ["version", "pois", "rooms", "search", "manual"].every((k) => k in exported));
check("export manual layer lists the edits", exported.manual.add.some((a) => a.label === "Study lamp") && exported.manual.delete.length === 1, JSON.stringify(exported.manual).slice(0, 300));

await clickText(".poi-tools button", "Reset edits");
await sleep(500);
check("reset clears the saved edits", (await stored()) === null);
await (await page.$(".poi-panel input[type=file]")).uploadFile(`${OUT}/${files[0]}`);
await sleep(2000);
saved = await stored();
check("import restores the same edits", saved?.added?.[0]?.label === "Study lamp" && saved.deleted.length === 1, `${saved?.added?.length} added, ${saved?.deleted?.length} deleted`);
await shot("06-after-import");

writeFileSync(`${OUT}/console.log`, log.join("\n"));
writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 2));
await browser.close();
const failed = results.filter((r) => !r.ok);
assert.equal(failed.length, 0, `${failed.length} checks failed`);
