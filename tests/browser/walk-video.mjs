// Screen recordings of Gausswalk driven only through its interface (keys, clicks, typing), on the
// real GPU in headless Chrome: the sofa -> kitchen cabinet walk-to, and a collision clip (rise
// above the sofa with Q, then walk into it with W, then into a wall).
//
//   npm run build && npx vite preview --port 4190 &
//   PORT=4190 node tests/browser/walk-video.mjs <walk|collide> <out dir> [query, e.g. "?renderer=aholo"]
//
// Writes <out>/<name>.mp4 (25 fps, from CDP screencast frames), <name>-check.png (a
// page.screenshot() at the end, to compare with the video's last frame) and <name>.json (where
// the camera ended, read from the page's test handle after the run). The Chrome window is
// 1440 x 987 so the screencast holds the whole 1440 x 900 page.

import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const MODE = process.argv[2] ?? "walk";
const OUT = resolve(process.argv[3] ?? "outputs/site_aholo");
const QUERY = process.argv[4] ?? "?renderer=aholo";
const NAME = process.env.NAME ?? `${MODE}`;
const PORT = process.env.PORT ?? "4190";
const FFMPEG = process.env.FFMPEG ?? "/home/utkarsh/.cache/uv/archive-v0/rwGyoKL8ewPnQVgz/lib/python3.13/site-packages/imageio_ffmpeg/binaries/ffmpeg-linux-x86_64-v9.0.2";
const puppeteer = createRequire(import.meta.url)(process.env.PUPPETEER_CORE ?? "/home/utkarsh/r2-wt/viewer-app/node_modules/puppeteer-core");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

mkdirSync(OUT, { recursive: true });
const frameDir = `${OUT}/${NAME}-frames`;
rmSync(frameDir, { recursive: true, force: true });
mkdirSync(frameDir, { recursive: true });

const browser = await puppeteer.launch({
  executablePath: "/usr/bin/google-chrome",
  headless: true,
  args: ["--no-sandbox", "--ignore-gpu-blocklist", "--use-angle=vulkan", "--enable-features=Vulkan", "--window-size=1440,987"],
  defaultViewport: { width: 1440, height: 900 },
  protocolTimeout: 1800000,
});
const page = await browser.newPage();
const log = [];
page.on("console", (m) => log.push(`${m.type()}: ${m.text()}`));
const state = () =>
  page.evaluate(() => {
    const { viewer, poi, director } = window.gausswalk;
    const kit = poi.baseKit;
    const c = viewer.camera.position;
    const f = kit.viewerToFloor([c.x, c.y, c.z]);
    return { floor_m: f.map((v) => +v.toFixed(3)), tier: director.lastPlanTier, collider: poi.rooms?.colliderUrl ?? null, renderer: viewer.kind };
  });

const SCENE = process.env.SCENE ?? "new-home-r2";
await page.goto(`http://localhost:${PORT}/${QUERY}#${SCENE}`, { waitUntil: "domcontentloaded" });
await page.waitForSelector("#loader.done", { timeout: 600000 });
await page.waitForFunction(() => window.gausswalk.poi.markerCount > 0 && window.gausswalk.poi.rooms?.colliderUrl, { timeout: 120000 });
await sleep(4000);

// Record.
const cdp = await page.createCDPSession();
let frames = 0;
const times = [];
cdp.on("Page.screencastFrame", async (event) => {
  const index = frames++;
  times.push(event.metadata.timestamp);
  writeFileSync(`${frameDir}/${String(index).padStart(5, "0")}.jpg`, Buffer.from(event.data, "base64"));
  await cdp.send("Page.screencastFrameAck", { sessionId: event.sessionId }).catch(() => {});
});
await cdp.send("Page.startScreencast", { format: "jpeg", quality: 85, everyNthFrame: 1 });

const result = { mode: MODE, query: QUERY };
// Corridor modes: "path" follows the capture path (C, then Space after a while); "wall" walks
// straight (W) from the start view, then turns left 90 degrees and walks into the wall.
if (MODE === "path" || MODE === "wall") {
  result.start = await state();
  if (MODE === "path") {
    await page.keyboard.press("KeyC");
    await sleep(14000);
    result.following = await page.evaluate(() => ({ active: window.gausswalk.player.active, playing: window.gausswalk.player.playing, t: window.gausswalk.player.t }));
    await page.keyboard.press("Space");
    await sleep(1500);
  } else {
    await page.keyboard.down("KeyW");
    await sleep(4000);
    await page.keyboard.up("KeyW");
    await sleep(600);
    result.walked = await state();
    await page.keyboard.down("ArrowLeft");
    await sleep(1000);
    await page.keyboard.up("ArrowLeft");
    await page.keyboard.down("KeyW");
    await sleep(6000);
    await page.keyboard.up("KeyW");
    await sleep(800);
    result.into_wall = await state();
    await page.keyboard.down("ArrowRight");
    await sleep(2000);
    await page.keyboard.up("ArrowRight");
    await page.keyboard.down("KeyW");
    await sleep(6000);
    await page.keyboard.up("KeyW");
    await sleep(800);
    result.into_other_wall = await state();
  }
}

// Fly to the sofa: F, type, Enter (the search's first result).
if (MODE === "walk" || MODE === "collide") {
  await page.keyboard.press("KeyF");
  await sleep(500);
  await page.keyboard.type("sofa", { delay: 80 });
  await sleep(900);
  await page.keyboard.press("Enter");
  await sleep(4500);
  result.at_sofa = await state();
}

if (MODE === "walk") {
  // Walk to the kitchen cabinet: open the card, type, pick the cabinet, Walk there.
  await page.click(".card-route .card-head");
  await sleep(500);
  await page.click("#route-search");
  await page.keyboard.type("cabinet", { delay: 80 });
  await sleep(900);
  await page.click('.route-result[data-id="cabinet-x+4y-3"]');
  await sleep(1800);
  result.summary = await page.$eval("#route-summary", (e) => e.textContent);
  await page.click("#route-walk");
  await page.waitForFunction(() => document.getElementById("route-stop").hidden, { timeout: 90000, polling: 250 }).catch(() => {});
  await sleep(2500);
  result.end = await state();
  result.arrival = await page.$eval("#route-arrival", (e) => (e.hidden ? "" : e.textContent));
} else if (MODE === "collide") {
  // Rise above the sofa (Q), then walk into it (W), then turn toward a wall and walk into it.
  await page.keyboard.down("KeyQ");
  await sleep(1400);
  await page.keyboard.up("KeyQ");
  await sleep(600);
  result.risen = await state();
  await page.keyboard.down("KeyW");
  await sleep(5000);
  await page.keyboard.up("KeyW");
  await sleep(800);
  result.into_sofa = await state();
  await page.keyboard.down("ArrowLeft");
  await sleep(1000);
  await page.keyboard.up("ArrowLeft");
  await page.keyboard.down("KeyW");
  await sleep(6000);
  await page.keyboard.up("KeyW");
  await sleep(800);
  result.into_wall = await state();
}

await page.screenshot({ path: `${OUT}/${NAME}-check.png` });
await sleep(300);
await cdp.send("Page.stopScreencast");
await sleep(300);
await browser.close();

// Frames to a 25 fps video, each frame held for its own duration.
const list = [];
for (let i = 0; i < frames; i++) {
  const next = i + 1 < frames ? times[i + 1] : times[i] + 0.04;
  list.push(`file '${frameDir}/${String(i).padStart(5, "0")}.jpg'`, `duration ${Math.max(0.001, next - times[i]).toFixed(4)}`);
}
writeFileSync(`${frameDir}/list.txt`, list.join("\n") + "\n");
execFileSync(FFMPEG, ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", `${frameDir}/list.txt`, "-vf", "fps=25,scale=1440:-2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "22", `${OUT}/${NAME}.mp4`]);
result.frames = frames;
result.seconds = +(times.at(-1) - times[0]).toFixed(1);
result.log = log.filter((l) => /collider|walk to|error/i.test(l)).slice(0, 20);
writeFileSync(`${OUT}/${NAME}.json`, JSON.stringify(result, null, 1));
console.log(JSON.stringify(result, null, 1));
