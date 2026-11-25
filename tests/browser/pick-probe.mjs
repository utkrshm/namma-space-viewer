// Probe: does Spark's raycast find a surface under the cursor? Prints viewer.pick results on a grid.
import { createRequire } from "node:module";
const puppeteer = createRequire(import.meta.url)(process.env.PUPPETEER_CORE ?? "/home/utkarsh/r2-wt/viewer-app/node_modules/puppeteer-core");
const browser = await puppeteer.launch({ executablePath: "/usr/bin/google-chrome", headless: true, protocolTimeout: 600000,
  args: ["--no-sandbox", "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--window-size=700,440"], defaultViewport: { width: 700, height: 440 } });
const page = await browser.newPage();
page.on("pageerror", (e) => console.log("pageerror", e.message));
await page.goto(`http://localhost:4175/#${process.argv[2] ?? "vyas-room-r2"}`, { waitUntil: "domcontentloaded" });
await page.waitForSelector("#loader.done", { timeout: 300000 });
await page.waitForSelector(".poi-panel:not([hidden])", { timeout: 60000 });
const out = await page.evaluate(() => {
  const { viewer } = window.gausswalk;
  const rect = viewer.canvas.getBoundingClientRect();
  const rows = [];
  for (const fy of [0.3, 0.5, 0.7, 0.85]) for (const fx of [0.3, 0.5, 0.8]) {
    const t = performance.now();
    const p = viewer.pick(rect.left + rect.width * fx, rect.top + rect.height * fy);
    rows.push({ fx, fy, hit: p ? [p.x, p.y, p.z].map((v) => +v.toFixed(2)) : null, ms: Math.round(performance.now() - t) });
  }
  const cam = viewer.camera.position;
  return { cam: [cam.x, cam.y, cam.z].map((v) => +v.toFixed(2)), rows, mesh: viewer.mesh !== undefined };
});
console.log(JSON.stringify(out, null, 1));
await browser.close();
