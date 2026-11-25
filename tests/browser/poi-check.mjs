// Browser check of POI tagging in real Chrome (software WebGL, so no GPU is used).
//
//   npm run build && npx vite preview --port 4175 &       # serves dist/ and build/assets/
//   node tests/browser/poi-check.mjs [scene-id] [out-dir]
//
// Needs puppeteer-core (not a dependency of this repo): PUPPETEER_CORE=<path to its folder>.
// Steps: open the scene, search and fly to a POI, add a POI by clicking the splat, rename it,
// reload and see it persist, move and delete a pipeline POI, export, reset, import.
// Screenshots and the exported file go to <out-dir>. It exits non-zero when a check fails.

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const SCENE = process.argv[2] ?? "vyas-room-r2";
const OUT = process.argv[3] ?? "outputs/spacegen/r2/web_poi/browser";
const PAGE_URL = `http://localhost:4175/#${SCENE}`;
const puppeteer = createRequire(import.meta.url)(process.env.PUPPETEER_CORE ?? "/home/utkarsh/r2-wt/viewer-app/node_modules/puppeteer-core");
mkdirSync(OUT, { recursive: true });

const browser = await puppeteer.launch({
  executablePath: "/usr/bin/google-chrome",
  headless: true,
  args: ["--no-sandbox", "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "--window-size=1000,640"],
  protocolTimeout: 600000,
  defaultViewport: { width: 1000, height: 640 },
});
const page = await browser.newPage();
const log = [];
page.on("console", (m) => log.push(`${m.type()}: ${m.text()}`));
page.on("pageerror", (e) => log.push(`pageerror: ${e.message}`));
const client = await page.createCDPSession();
await client.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: resolve(OUT) });

const shot = (name) => page.screenshot({ path: `${OUT}/${name}.png` });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name} ${detail}`);
};

async function open() {
  await page.goto(PAGE_URL, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#loader.done", { timeout: 240000 });
  await page.waitForSelector(".poi-panel:not([hidden])", { timeout: 30000 });
  await sleep(1500);
}
const stored = () => page.evaluate((s) => JSON.parse(localStorage.getItem(`gausswalk.poi-edits.v1.${s}`) ?? "null"), SCENE);
/** Pixel-level change between two screenshots of the 3D view, as a share of differing bytes. */
const canvasHash = () => page.evaluate(() => {
  const c = document.querySelector("#viewport canvas");
  const d = document.createElement("canvas");
  d.width = 64; d.height = 40;
  d.getContext("2d").drawImage(c, 0, 0, 64, 40);
  return Array.from(d.getContext("2d").getImageData(0, 0, 64, 40).data);
});
const diff = (a, b) => a.reduce((n, v, i) => n + Math.abs(v - b[i]), 0) / a.length;

await open();
await shot("01-scene-with-markers");
const counts = await page.evaluate(() => ({ minimap: !!document.querySelector("#minimap"), panel: !!document.querySelector(".poi-panel") }));
check("POI panel and plan are present", counts.panel && counts.minimap);

// Search and fly-to ------------------------------------------------------
const before = await canvasHash();
await page.type(".poi-search", "bed");
await sleep(300);
const rows = await page.$$eval(".poi-result", (b) => b.map((x) => x.textContent));
check("search lists results", rows.length > 0, JSON.stringify(rows));
await shot("02-search-results");
await page.click(".poi-result");
await sleep(2500);
await shot("03-after-fly-to");
const after = await canvasHash();
check("fly-to moved the camera (view changed)", diff(before, after) > 2, `mean pixel change ${diff(before, after).toFixed(1)}`);
check("card shows the POI", await page.$eval(".poi-card", (c) => !c.hidden && c.querySelector(".poi-name").value.length > 0));
await page.evaluate(() => document.querySelector(".poi-close").click());
await page.evaluate(() => { const i = document.querySelector(".poi-search"); i.value = ""; i.dispatchEvent(new Event("input")); });

// Add a POI by clicking the splat ---------------------------------------------
await page.click(".poi-tool-add");
const box = await (await page.$("#viewport canvas")).boundingBox();
await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.62);
await sleep(1500);
const naming = await page.$(".poi-card .poi-name:not([readonly])");
check("click on the splat placed a POI and asks for a name", !!naming, (await page.$eval(".poi-status", (s) => s.textContent)));
if (naming) {
  await page.$eval(".poi-name", (i) => i.select());
  await page.keyboard.type("Study lamp");
  await page.keyboard.press("Enter");
}
await sleep(800);
await shot("04-poi-added");
let saved = await stored();
check("added POI is saved in localStorage", saved?.added?.[0]?.label === "Study lamp", JSON.stringify(saved?.added?.[0]?.centre_m));

// Reload ------------------------------------------------------------------
await open();
saved = await stored();
check("edits survive a reload", saved?.added?.[0]?.label === "Study lamp");
await page.type(".poi-search", "study lamp");
await sleep(300);
const found = await page.$$eval(".poi-result-label", (b) => b.map((x) => x.textContent));
check("the added POI is searchable after reload", found[0] === "Study lamp", JSON.stringify(found));
await page.click(".poi-result");
await sleep(2500);
await shot("05-reload-found-and-flown-to");

// Rename, move and delete a pipeline POI ------------------------------------
await page.evaluate(() => { const i = document.querySelector(".poi-search"); i.value = ""; i.dispatchEvent(new Event("input")); });
await page.type(".poi-search", "bed");
await sleep(300);
await page.click(".poi-result");
await sleep(2000);
const original = await page.$eval(".poi-name", (i) => i.value);
await page.evaluate(() => [...document.querySelectorAll(".poi-actions button")].find((b) => b.textContent === "Rename").click());
await page.keyboard.type("Sleeping bed");
await page.keyboard.press("Enter");
await sleep(800);
saved = await stored();
const patchKeys = Object.values(saved.changed)[0] ?? {};
check("renaming a pipeline POI saves a patch, not a copy", patchKeys.label === "Sleeping bed" && Object.keys(saved.changed).length === 1, `was "${original}"`);

await page.evaluate(() => [...document.querySelectorAll(".poi-actions button")].find((b) => b.textContent === "Move").click());
await page.mouse.click(box.x + box.width * 0.35, box.y + box.height * 0.7);
await sleep(1500);
saved = await stored();
const moved = Object.values(saved.changed)[0];
check("moving a pipeline POI saves its new position", Array.isArray(moved?.centre_m));
await shot("06-renamed-and-moved");

await page.evaluate(() => [...document.querySelectorAll(".poi-actions button")].find((b) => b.textContent === "Delete").click());
await sleep(600);
saved = await stored();
check("deleting a pipeline POI hides it (id kept for the backend)", saved.deleted.length === 1 && Object.keys(saved.changed).length === 0);
await shot("07-deleted");

// Export, reset, import -------------------------------------------------------
await page.evaluate(() => [...document.querySelectorAll(".poi-tools button")].find((b) => b.textContent === "Export").click());
await sleep(1500);
const files = readdirSync(OUT).filter((f) => f.endsWith("-pois.json"));
check("export wrote a JSON file", files.length === 1, files.join());
const exported = JSON.parse(readFileSync(`${OUT}/${files[0]}`, "utf8"));
check("export has the pois.json keys", ["version", "pois", "rooms", "search", "manual"].every((k) => k in exported));
check("export manual layer lists the edits", exported.manual.add.some((a) => a.label === "Study lamp") && exported.manual.delete.length === 1, JSON.stringify(exported.manual).slice(0, 300));

await page.evaluate(() => [...document.querySelectorAll(".poi-tools button")].find((b) => b.textContent.startsWith("Reset edits")).click());
await sleep(500);
check("reset clears the saved edits", (await stored()) === null);
const input = await page.$(".poi-panel input[type=file]");
await input.uploadFile(`${OUT}/${files[0]}`);
await sleep(1500);
saved = await stored();
check("import restores the same edits", saved?.added?.[0]?.label === "Study lamp" && saved.deleted.length === 1, `${saved?.added?.length} added, ${saved?.deleted?.length} deleted`);
await shot("08-after-import");

writeFileSync(`${OUT}/console.log`, log.join("\n"));
await browser.close();
const failed = results.filter((r) => !r.ok);
writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 2));
assert.equal(failed.length, 0, `${failed.length} checks failed`);
