// Browser check of the rooms card in real Chrome (software WebGL, no GPU).
//
//   npm run build && npx vite preview --port 4178 &
//   PORT=4178 node tests/browser/rooms-check.mjs <scene-id> <out-dir> [expect-rooms]
//
// Needs puppeteer-core (PUPPETEER_CORE=<path to its folder>). Steps: open the scene, read the
// rooms dropdown, select a room (outline and picture strip), rename it, reload and see the name
// persist, export the POI JSON and look for the name in its room entry, and report which
// boundary free fly uses (mesh or outline). Exits non-zero when a check fails.

import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const SCENE = process.argv[2] ?? "vyas-room-r2";
const OUT = resolve(process.argv[3] ?? "outputs/spacegen/r2/rooms_v2/screens");
const EXPECT_ROOMS = Number(process.argv[4] ?? 1);
const PAGE_URL = `http://localhost:${process.env.PORT ?? "4178"}/#${SCENE}`;
const puppeteer = createRequire(import.meta.url)(process.env.PUPPETEER_CORE ?? "/home/utkarsh/r2-wt/viewer-app/node_modules/puppeteer-core");
mkdirSync(OUT, { recursive: true });
const startedAt = Date.now();

const browser = await puppeteer.launch({
  executablePath: "/usr/bin/google-chrome",
  headless: true,
  args: ["--no-sandbox", ...(process.env.GPU ? ["--use-angle=vulkan", "--enable-features=Vulkan"] : ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"]), "--ignore-gpu-blocklist", "--window-size=1100,700"],
  protocolTimeout: 900000,
  defaultViewport: { width: 1100, height: 700 },
});
const page = await browser.newPage();
const log = [];
page.on("console", (m) => log.push(`${m.type()}: ${m.text()}`));
page.on("pageerror", (e) => log.push(`pageerror: ${e.message}`));
const client = await page.createCDPSession();
await client.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: OUT });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = (name) => page.screenshot({ path: `${OUT}/${SCENE}-${name}.png` });
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name} ${detail}`);
}

async function open(reload) {
  if (reload) await page.reload({ waitUntil: "domcontentloaded", timeout: 0 });
  else await page.goto(PAGE_URL, { waitUntil: "domcontentloaded", timeout: 0 });
  await page.waitForSelector("#loader.done", { timeout: 600000 });
  await page.waitForSelector(".card-rooms:not([hidden])", { timeout: 60000 });
  // The card starts folded to its title line; open it.
  await page.click(".card-rooms .card-head");
  await sleep(2000);
}

try {
  await open(false);
  await page.evaluate(() => localStorage.clear());
  await open(true);

  const options = await page.$$eval(".rooms-select option", (o) => o.map((x) => x.textContent));
  check("dropdown lists the rooms", options.length === EXPECT_ROOMS + 1 && options[1] === "Room A", JSON.stringify(options));
  const column = await page.$eval(".card-rooms", (el) => !!el.closest("#column"));
  check("card sits in the floating plan column", column);

  const target = options[Math.min(2, options.length - 1)];
  const value = await page.$$eval(".rooms-select option", (o, t) => o.find((x) => x.textContent === t).value, target);
  await page.select(".rooms-select", value);
  await sleep(3000);
  const shots = await page.$$eval(".rooms-shot img", (i) => i.length);
  check("selecting a room shows its pictures", shots > 0 && shots <= 12, `${shots} pictures`);
  const loaded = await page.$$eval(".rooms-shot img", (i) => i.filter((x) => x.complete && x.naturalWidth > 0).length);
  check("pictures load", loaded === shots, `${loaded}/${shots}`);
  const scroll = await page.$eval(".rooms-strip", (s) => ({ sw: s.scrollWidth, cw: s.clientWidth, ox: getComputedStyle(s).overflowX }));
  check("strip scrolls sideways", scroll.ox === "auto" && (scroll.sw > scroll.cw || shots < 5), JSON.stringify(scroll));
  const groups = await page.evaluate(() => window.gausswalk.viewer.scene.children.filter((c) => c.isGroup).map((g) => g.children.length));
  check("3D scene holds the room outline and doorway markers", groups.some((n) => n >= 1), JSON.stringify(groups));
  await shot("selected");

  await page.click(".rooms-detail .rooms-button");
  await page.type(".rooms-name", "Bedroom 1");
  await shot("renaming");
  await page.keyboard.press("Enter");
  await sleep(1000);
  const title = await page.$eval(".rooms-title", (e) => e.textContent);
  check("rename shows the new name", title === "Bedroom 1", title);
  const stored = await page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.includes("poi-edits")).map(([, v]) => v).join("|"));
  check("name is saved in localStorage", stored.includes("Bedroom 1"));
  await shot("renamed");

  await open(true);
  const afterReload = await page.$$eval(".rooms-select option", (o) => o.map((x) => x.textContent));
  check("name persists after reload", afterReload.some((t) => t.startsWith("Bedroom 1")), JSON.stringify(afterReload));

  const buttons = await page.$$eval(".poi-tool", (b) => b.map((x) => x.textContent));
  await (await page.$$(".poi-tool"))[buttons.indexOf("Export")].click();
  await sleep(2500);
  const file = readdirSync(OUT).find((f) => f.endsWith("-pois.json") && f.startsWith(SCENE) && statSync(`${OUT}/${f}`).mtimeMs >= startedAt);
  const data = file ? JSON.parse(readFileSync(`${OUT}/${file}`, "utf8")) : null;
  check("export holds the name in the room entry", !!data && data.rooms.some((r) => r.label === "Bedroom 1" && /^Room [A-Z]+$/.test(r.id)), file ?? "no file");
  check("export keeps the schema keys", !!data && ["version", "pois", "rooms", "search", "manual"].every((k) => k in data));

  const boundary = await page.evaluate(() => window.gausswalk.controls.area?.constructor?.name ?? "none");
  console.log(`INFO  free-fly boundary class: ${boundary}`);
  await shot("final");
} catch (error) {
  console.log(`ERROR ${error.message}`);
  results.push({ name: "script", ok: false });
} finally {
  console.log(log.filter((l) => /error|warn/i.test(l)).slice(0, 15).join("\n"));
  await browser.close();
}
const failed = results.filter((r) => !r.ok);
console.log(`${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
