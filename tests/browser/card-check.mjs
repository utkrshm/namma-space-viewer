// Short browser check of the POI card of a pipeline POI: room, type and photo.
//   node tests/browser/card-check.mjs [scene-id] [out-dir]
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
const SCENE = process.argv[2] ?? "vyas-room-r2";
const OUT = resolve(process.argv[3] ?? "outputs/spacegen/r2/web_poi/screens");
mkdirSync(OUT, { recursive: true });
const puppeteer = createRequire(import.meta.url)(process.env.PUPPETEER_CORE ?? "/home/utkarsh/r2-wt/viewer-app/node_modules/puppeteer-core");
const browser = await puppeteer.launch({ executablePath: "/usr/bin/google-chrome", headless: true, protocolTimeout: 900000,
  args: ["--no-sandbox", ...(process.env.GPU ? ["--use-angle=vulkan", "--enable-features=Vulkan"] : ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"]), "--window-size=1000,640"], defaultViewport: { width: 1000, height: 640 } });
const page = await browser.newPage();
const failed = [];
page.on("requestfailed", (r) => failed.push(r.url()));
await page.goto(`http://localhost:${process.env.PORT ?? "4178"}/#${SCENE}`, { waitUntil: "domcontentloaded", timeout: 0 });
await page.waitForSelector("#loader.done", { timeout: 900000 });
await page.waitForSelector(".poi-panel:not([hidden])", { timeout: 60000 });
await page.keyboard.press("KeyS"); // the search overlay
await new Promise((r) => setTimeout(r, 600));
await page.keyboard.type("bed");
await new Promise((r) => setTimeout(r, 600));
await page.click(".search-result");
await page.waitForSelector(".poi-card .poi-name", { timeout: 60000 });
let ok = false;
for (let i = 0; i < 60 && !ok; i++) {
  ok = await page.evaluate(() => { const i = document.querySelector(".poi-thumb"); return !!i && i.complete && i.naturalWidth > 0; });
  if (!ok) await new Promise((r) => setTimeout(r, 2000));
}
const facts = await page.$eval(".poi-facts", (f) => f.textContent);
console.log(`${ok ? "PASS" : "FAIL"}  card photo loaded; facts: ${facts}`);
console.log("failed requests:", JSON.stringify(failed.filter((u) => !u.includes("fonts."))));
await page.screenshot({ path: `${OUT}/07-pipeline-poi-card.png` });
await browser.close();
process.exit(ok ? 0 : 1);
