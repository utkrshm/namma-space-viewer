// Second browser check: the New Home bundle (6 rooms, 7 doorways, mesh) shown over the Hostel
// splat, so the splat does NOT match the bundle (the New Home splat is not built). It checks the
// UI side only: pictures load, doorway labels exist, the mesh collider is the free-fly boundary,
// and takes screenshots. Usage: node tests/browser/rooms-demo-check.mjs <out-dir>
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const OUT = resolve(process.argv[2] ?? "outputs/spacegen/r2/rooms_v2/screens");
const puppeteer = createRequire(import.meta.url)(process.env.PUPPETEER_CORE ?? "/home/utkarsh/r2-wt/viewer-app/node_modules/puppeteer-core");
mkdirSync(OUT, { recursive: true });
const browser = await puppeteer.launch({
  executablePath: "/usr/bin/google-chrome",
  headless: true,
  args: ["--no-sandbox", ...(process.env.GPU ? ["--use-angle=vulkan", "--enable-features=Vulkan"] : ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"]), "--ignore-gpu-blocklist", "--window-size=1100,700"],
  protocolTimeout: 1800000,
  defaultViewport: { width: 1100, height: 700 },
});
const page = await browser.newPage();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name} ${detail}`);
};
try {
  await page.goto(`http://localhost:${process.env.PORT ?? "4178"}/#rooms-demo`, { waitUntil: "domcontentloaded", timeout: 0 });
  await page.waitForSelector("#loader.done", { timeout: 1800000 });
  await page.waitForSelector(".card-rooms:not([hidden])", { timeout: 120000 });
  await page.click(".card-rooms .card-head"); // the card starts folded
  await sleep(5000);
  const options = await page.$$eval(".rooms-select option", (o) => o.map((x) => x.textContent));
  check("six rooms in the dropdown", options.length === 7 && options[6] === "Room F", JSON.stringify(options));
  const labels = await page.evaluate(() => window.gausswalk.viewer.scene.children.flatMap((g) => g.children ?? []).filter((c) => c.userData?.doorway).map((c) => c.userData.doorway));
  check("seven doorway markers in the 3D scene", labels.length === 7, labels.join(","));
  const mesh = await page.evaluate(() => Boolean(window.gausswalk.controls.area?.walls?.length));
  check("free fly uses the mesh collider", mesh);

  const value = await page.$$eval(".rooms-select option", (o) => o[2].value);
  await page.select(".rooms-select", value);
  await sleep(20000);
  const loaded = await page.$$eval(".rooms-shot img", (i) => [i.filter((x) => x.complete && x.naturalWidth > 0).length, i.length]);
  check("room pictures load", loaded[0] === loaded[1] && loaded[1] > 0, JSON.stringify(loaded));
  await page.screenshot({ path: `${OUT}/rooms-demo-room-b.png` });
} catch (error) {
  console.log(`ERROR ${error.message}`);
  results.push(false);
} finally {
  await browser.close();
}
console.log(`${results.filter(Boolean).length}/${results.length} checks passed`);
process.exit(results.every(Boolean) ? 0 : 1);
