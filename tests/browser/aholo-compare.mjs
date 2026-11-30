// Spark vs Aholo on the same scene, in real Chrome on the real GPU (ANGLE / Vulkan, headless).
//
//   npm run build && npx vite preview --port 4190 &
//   PORT=4190 node tests/browser/aholo-compare.mjs <scene-id> <out dir> [extra query, e.g. "&taa=1"]
//
// For each renderer (`?renderer=spark` the Spark path, `?renderer=aholo` the Aholo path, also the default page):
//   - load time: navigation to the loader's "done", and the bytes downloaded (CDP, all requests);
//   - the same camera poses (POIs' standing points looking at the POI, and fixed floor-frame
//     spots), same 1440 x 900 window: screenshots with the places hidden (image quality) and,
//     at two poses, with places, a planned route and the mesh on (overlays);
//   - frame rate with vsync and the frame limit off: still, and while the camera turns.
// Writes <out>/<renderer>/<pose>.png and <out>/compare.json. Camera poses are set through the
// page's test handle (window.gausswalk), so both renderers see exactly the same pose.
// Needs puppeteer-core: PUPPETEER_CORE=<path to its folder>.

import { execSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const SCENE = process.argv[2] ?? "new-home-r2";
const OUT = resolve(process.argv[3] ?? "outputs/site_aholo");
const EXTRA = process.argv[4] ?? "";
const PORT = process.env.PORT ?? "4190";
// RENDERERS: comma-separated names; a name may carry its own URL query as name=query, e.g.
// "aholo-free=renderer=aholo&autofree=1" (then EXTRA is not added).
const RENDERERS = (process.env.RENDERERS ?? "spark,aholo").split(",");
const queryOf = (renderer) => {
  const at = renderer.indexOf("=");
  if (at > 0) return `?${renderer.slice(at + 1)}`;
  return renderer === "spark" ? "?renderer=spark" : `?renderer=${renderer}${EXTRA}`;
};
const nameOf = (renderer) => (renderer.includes("=") ? renderer.slice(0, renderer.indexOf("=")) : renderer);
const puppeteer = createRequire(import.meta.url)(process.env.PUPPETEER_CORE ?? "/home/utkarsh/r2-wt/viewer-app/node_modules/puppeteer-core");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Whole-GPU memory in use (MiB); the GPU is shared, so the difference is only indicative.
const gpuMemoryMiB = () => Number(execSync("nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits").toString().split("\n")[0]);
// GPU memory (MiB) of one Chrome: the graphics memory nvidia-smi lists for the processes under its
// browser process (the GPU process holds the WebGL contexts). Not disturbed by other GPU users.
function chromeGpuMiB(browser) {
  const root = browser.process()?.pid;
  if (!root) return null;
  const children = new Map();
  for (const line of execSync("ps -eo pid=,ppid=").toString().trim().split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  const tree = new Set([root]);
  for (const pid of tree) for (const child of children.get(pid) ?? []) tree.add(child);
  const xml = execSync("nvidia-smi -q -x").toString();
  let total = 0;
  for (const match of xml.matchAll(/<pid>(\d+)<\/pid>[\s\S]*?<used_memory>(\d+) MiB<\/used_memory>/g)) if (tree.has(Number(match[1]))) total += Number(match[2]);
  return total;
}

// Poses. `start`: the page's first view. `frame`: a capture pose (index into poses.json), on the
// capture path where the splat was trained. `from` / `at`: floor frame (metres, z up), `from` is
// [x, y] at eye height 1.5 m unless given as [x, y, z], `at` a floor point or a POI id (its
// centre); these are off the capture path. POSES_FILE=<json> replaces the list.
const POSES = {
  "new-home-r2": [
    { name: "01-start-roomA-sofa", start: true },
    { name: "02-roomA-sofa-table", frame: 894 },
    { name: "03-kitchen-cabinet", from: [3.345, -2.398], at: "cabinet-x+4y-3" },
    { name: "04-roomC-left-wall", from: [-4.055, -0.148, 1.5], at: [-4.6, 2.6, 1.1] },
    { name: "05-roomC-sofa", from: [-4.454, -0.903], at: "sofa-x-7y+4" },
    { name: "06-roomB-bed", frame: 277 },
    { name: "07-roomE-wardrobe", from: [-0.863, 2.194], at: "wardrobe-x-5y+5" },
    { name: "08-roomF-sink", from: [1.095, -2.398], at: "sink-x+4y-8" },
    { name: "09-roomA-window", from: [3.934, 0.629], at: "windowpane-x+11y+0" },
  ],
  "vyas-room-r2": [{ name: "01-start", start: true }],
};
const OVERLAY_POSES = (process.env.OVERLAY_POSES ?? "01-start-roomA-sofa,04-roomC-left-wall").split(",");
const capture = JSON.parse(readFileSync(new URL(`../../build/assets/${SCENE}/poses.json`, import.meta.url), "utf8")).frames;

async function launch(benchmark) {
  const args = ["--no-sandbox", "--ignore-gpu-blocklist", "--use-angle=vulkan", "--enable-features=Vulkan"];
  if (benchmark) args.push("--disable-gpu-vsync", "--disable-frame-rate-limit");
  return puppeteer.launch({ executablePath: "/usr/bin/google-chrome", headless: true, args, protocolTimeout: 1800000, defaultViewport: { width: 1440, height: 900 } });
}

async function open(browser, renderer) {
  const page = await browser.newPage();
  const log = [];
  page.on("console", (m) => log.push(`${m.type()}: ${m.text()}`));
  page.on("pageerror", (e) => log.push(`pageerror: ${e.message}`));
  const cdp = await page.createCDPSession();
  await cdp.send("Network.enable");
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  let bytes = 0;
  let splatBytes = 0;
  const urls = new Map();
  cdp.on("Network.responseReceived", (e) => urls.set(e.requestId, e.response.url));
  cdp.on("Network.loadingFinished", (e) => {
    bytes += e.encodedDataLength;
    if (/scene\.(sog|esz)|lod-meta|\.esz/.test(urls.get(e.requestId) ?? "")) splatBytes += e.encodedDataLength;
  });
  const query = queryOf(renderer);
  const t0 = Date.now();
  await page.goto(`http://localhost:${PORT}/${query}#${SCENE}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#loader.done", { timeout: 600000 });
  const loadMs = Date.now() - t0;
  await page.waitForFunction(() => window.gausswalk.poi.markerCount > 0 && window.gausswalk.poi.baseKit, { timeout: 60000 });
  await sleep(3500); // the header hides about 3 s after the scene is ready
  return { page, log, loadMs, bytes: () => bytes, splatBytes: () => splatBytes };
}

async function setPose(page, pose) {
  if (pose.frameName !== undefined) pose = { ...pose, frame: capture.findIndex((f) => f.name === pose.frameName) };
  if (pose.frame !== undefined) pose = { ...pose, start: true, p: capture[pose.frame].p, q: capture[pose.frame].q };
  await page.evaluate((pose) => {
    const { viewer, controls, poi, THREE, director, player } = window.gausswalk;
    director.stop();
    if (player.active) player.exit();
    controls.enabled = true;
    const kit = poi.baseKit;
    const v = (p) => new THREE.Vector3(...kit.frames.floorToViewer(p));
    const c = viewer.camera;
    if (pose.start) {
      c.position.fromArray(pose.p ?? window.__start.p);
      c.quaternion.fromArray(pose.q ?? window.__start.q);
    } else {
      const from = pose.from.length === 3 ? pose.from : [...pose.from, 1.5];
      const at = typeof pose.at === "string" ? kit.pois.find((p) => p.id === pose.at).centre_m : pose.at;
      c.position.copy(v(from));
      c.lookAt(v(at));
    }
    if (pose.raw) {
      // Exactly the capture pose: free fly off, so neither the collider nor the controls move it.
      controls.enabled = false;
      c.updateMatrixWorld(true);
    } else {
      controls.syncFromCamera();
    }
  }, pose);
  await sleep(2500); // let the sort (and Aholo's packing) settle
}

async function frameRate(page, turning, ms = 5000) {
  return page.evaluate(
    async (turning, ms) => {
      const { viewer, controls } = window.gausswalk;
      const yaw0 = controls.heading;
      const times = [];
      const t0 = performance.now();
      await new Promise((done) => {
        const step = (now) => {
          times.push(now);
          if (turning) {
            viewer.camera.rotateY(0.01);
            controls.syncFromCamera();
          }
          if (now - t0 < ms) requestAnimationFrame(step);
          else done();
        };
        requestAnimationFrame(step);
      });
      const gaps = times.slice(1).map((t, i) => t - times[i]).sort((a, b) => a - b);
      const pct = (q) => gaps[Math.min(gaps.length - 1, Math.floor(q * gaps.length))];
      void yaw0;
      return { frames: times.length, fps: (times.length - 1) / ((times.at(-1) - times[0]) / 1000), median_ms: pct(0.5), p95_ms: pct(0.95), max_ms: gaps.at(-1) };
    },
    turning,
    ms,
  );
}

mkdirSync(OUT, { recursive: true });
const result = { scene: SCENE, renderers_query: RENDERERS.map((r) => [nameOf(r), queryOf(r)]), extra: EXTRA, window: [1440, 900], renderers: {} };
const poses = process.env.POSES_FILE ? JSON.parse(readFileSync(process.env.POSES_FILE, "utf8")) : (POSES[SCENE] ?? POSES["new-home-r2"]);
const SHOTS_ONLY = !!process.env.SHOTS_ONLY; // skip the frame-rate runs

for (const renderer of RENDERERS) {
  const dir = `${OUT}/${nameOf(renderer)}`;
  mkdirSync(dir, { recursive: true });
  const entry = (result.renderers[nameOf(renderer)] = { query: queryOf(renderer) });

  // Image quality and overlays (vsync on, as a user sees it).
  const gpuBefore = gpuMemoryMiB();
  let browser = await launch(false);
  try {
    const { page, log, loadMs, bytes, splatBytes } = await open(browser, renderer);
    entry.gpu_memory_added_mib = gpuMemoryMiB() - gpuBefore;
    entry.chrome_gpu_mib = chromeGpuMiB(browser);
    entry.aholo_memory = await page.evaluate(() => window.gausswalk.viewer.aholo?.memoryInfo?.() ?? null);
    entry.load_ms = loadMs;
    entry.download_bytes = bytes();
    entry.splat_bytes = splatBytes();
    entry.backend = await page.evaluate(() => window.gausswalk.viewer.aholo?.backend ?? "three.js WebGL2 (Spark)");
    await page.evaluate(() => {
      const c = window.gausswalk.viewer.camera;
      window.__start = { p: c.position.toArray(), q: c.quaternion.toArray() };
    });
    await page.evaluate(() => window.gausswalk.poi.setPlacesVisible(false));
    for (const pose of poses) {
      await setPose(page, pose);
      await page.screenshot({ path: `${dir}/${pose.name}.png` });
    }

    // MESH_POSES=<names>: the same poses with the Mesh view fully on (places still hidden).
    const meshPoses = (process.env.MESH_POSES ?? "").split(",").filter(Boolean);
    if (meshPoses.length) {
      await page.evaluate(() => window.gausswalk.poi.meshReveal.setOn(true));
      await sleep(5000);
      for (const name of meshPoses) {
        const pose = poses.find((p) => p.name === name);
        if (!pose) continue;
        await setPose(page, pose);
        await page.evaluate(() => window.gausswalk.poi.meshReveal.hold(1));
        await sleep(800);
        await page.screenshot({ path: `${dir}/${name}-meshview.png` });
      }
      await page.evaluate(() => window.gausswalk.poi.meshReveal.setOn(false));
      await sleep(4000);
    }

    // Overlays: places on, a route to the kitchen cabinet, then the mesh at full cover and mid-wave.
    await page.evaluate(() => window.gausswalk.poi.setPlacesVisible(true));
    for (const name of OVERLAY_POSES) {
      const pose = poses.find((p) => p.name === name);
      if (!pose) continue;
      await setPose(page, pose);
      await page.screenshot({ path: `${dir}/${name}-places.png` });
    }
    const overlayPose = poses.find((p) => p.name === OVERLAY_POSES[0]);
    const routeTo = process.env.ROUTE_TO ?? "cabinet-x+4y-3";
    if (overlayPose) {
      await setPose(page, overlayPose);
      await page.evaluate((id) => window.gausswalk.director.preview(id), routeTo);
      await sleep(1500);
      await page.screenshot({ path: `${dir}/${OVERLAY_POSES[0]}-route.png` });
      await page.evaluate(() => window.gausswalk.poi.meshReveal.setOn(true));
      await sleep(5000);
      await page.screenshot({ path: `${dir}/${OVERLAY_POSES[0]}-mesh.png` });
      await page.evaluate(() => window.gausswalk.poi.meshReveal.hold(0.25));
      await sleep(2500);
      await page.screenshot({ path: `${dir}/${OVERLAY_POSES[0]}-mesh-wave.png` });
      await page.evaluate(() => window.gausswalk.poi.meshReveal.setOn(false));
      await sleep(4000);
    }
    // Held-out capture views (split "val", not used in training), at the capture camera's field of
    // view, interface hidden: the centre strip of the window has the capture frame's aspect, for a
    // comparison with the real (undistorted) photo (tools/photo_score.py).
    const photoFrames = capture.map((f, i) => [f, i]).filter(([f]) => f.split === "val").filter((_, k) => k % 15 === 7).map(([, i]) => i);
    if (photoFrames.length && !process.env.NO_PHOTO) {
      mkdirSync(`${dir}/photo`, { recursive: true });
      await page.evaluate(() => {
        window.gausswalk.poi.setPlacesVisible(false);
        // The planned route of the overlay shots is drawn in the 3D view: clear it (test handle).
        window.gausswalk.director.routeView?.clear();
      });
      await page.addStyleTag({ content: "body * { visibility: hidden !important; } #viewport, #viewport > canvas, .aholo-layer, .aholo-layer * { visibility: visible !important; }" });
      for (const index of photoFrames) {
        const frame = capture[index];
        await page.evaluate((fov) => {
          const { viewer } = window.gausswalk;
          window.__fov = fov;
          if (!window.__fovHook) {
            window.__fovHook = true;
            viewer.onFrame(() => {
              viewer.camera.fov = window.__fov;
              viewer.camera.updateProjectionMatrix();
            });
          }
        }, frame.fov);
        await setPose(page, { name: `photo-${frame.name}`, start: true, raw: true, p: frame.p, q: frame.q });
        const width = Math.round(900 * frame.aspect);
        await page.screenshot({ path: `${dir}/photo/${frame.name.replace(".jpg", "")}.png`, clip: { x: Math.round((1440 - width) / 2), y: 0, width, height: 900 } });
      }
      entry.photo_frames = photoFrames.map((i) => capture[i].name);
    }
    entry.log = log.filter((l) => !/^debug|%c/.test(l)).slice(0, 40);
    await page.close();
  } finally {
    await browser.close();
  }

  // Frame rate (vsync and the frame limit off).
  if (SHOTS_ONLY) continue;
  browser = await launch(true);
  try {
    const { page, loadMs } = await open(browser, renderer);
    entry.load_ms_runs = [entry.load_ms, loadMs];
    await page.evaluate(() => {
      const c = window.gausswalk.viewer.camera;
      window.__start = { p: c.position.toArray(), q: c.quaternion.toArray() };
    });
    // The first turn after loading (where a long frame showed), then a second one.
    await sleep(2000);
    entry.first_turn = await frameRate(page, true, 3000);
    entry.second_turn = await frameRate(page, true, 3000);
    entry.frame_rate = {};
    const benchPoses = (process.env.BENCH_POSES ?? `${poses[0].name},04-roomC-left-wall,08-roomF-sink`).split(",");
    for (const pose of poses.filter((p) => benchPoses.includes(p.name))) {
      await setPose(page, pose);
      entry.frame_rate[`${pose.name}-still`] = await frameRate(page, false);
      entry.frame_rate[`${pose.name}-turning`] = await frameRate(page, true);
    }
    entry.chrome_gpu_mib_after_turns = chromeGpuMiB(browser);
    await page.close();
    // One more cold load in a new page (cache off) for the load time.
    const again = await open(browser, renderer);
    entry.load_ms_runs.push(again.loadMs);
    await again.page.close();
  } finally {
    await browser.close();
  }
  console.log(renderer, JSON.stringify(entry, null, 1));
}

writeFileSync(`${OUT}/compare.json`, JSON.stringify(result, null, 1));
console.log(`wrote ${OUT}/compare.json`);
