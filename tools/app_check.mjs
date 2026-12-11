// Drives the phone app's page (`?app=1`) in headless Chrome at phone size and checks:
// it starts in the middle of the map; the scene streams as chunk LOD (block files fetched when
// the camera moves to another part of the house); a planned route shows "Navigate in AR".
//
//   npx vite --port 5174 --host 127.0.0.1 &      (dev server: serves src/ and build/assets/)
//   node tools/app_check.mjs <scene-id> <out dir> [--poi <label part>] [--url http://127.0.0.1:5174] [--size 412x915]
//
// Writes screenshots and check.json to <out dir>. WebGL runs in software (SwiftShader), so it is
// slow; the checks wait on the page's own state, not on time. Nothing leaves the machine.

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const [scene, outDir] = args;
const flag = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const base = flag("--url", "http://127.0.0.1:5174");
const wanted = flag("--poi", "television");
const [width, height] = flag("--size", "412x915").split("x").map(Number);
if (!scene || !outDir) throw new Error("usage: app_check.mjs <scene-id> <out dir> [--poi text] [--url base]");
mkdirSync(outDir, { recursive: true });

const port = 9334;
const chrome = spawn(
  "google-chrome",
  ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "app-check-"))}`,
   "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", `--window-size=${width},${height}`,
   "--no-first-run", "--disable-extensions", "about:blank"],
  { stdio: "ignore" },
);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function connect() {
  for (let i = 0; i < 50; i++) {
    try {
      const page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page");
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(200);
  }
  throw new Error("Chrome did not start");
}
const socket = new WebSocket(await connect());
await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
let nextId = 0;
const pending = new Map();
const log = [];
socket.addEventListener("message", ({ data }) => {
  const message = JSON.parse(data);
  if (message.id && pending.has(message.id)) {
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  } else if (message.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(message.params.type)) {
    log.push(`[${message.params.type}] ${message.params.args.map((a) => a.value ?? a.description).join(" ")}`);
  } else if (message.method === "Runtime.exceptionThrown") {
    log.push(`[exception] ${message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text}`);
  }
});
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
const evaluate = async (expression) => {
  const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result.value;
};
const shot = async (name) => {
  const { data } = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(outDir, `${name}.png`), Buffer.from(data, "base64"));
};
async function waitFor(expression, what, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await evaluate(expression)) return;
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const result = { scene, size: [width, height] };
try {
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: true });
  await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await send("Page.navigate", { url: `${base}/?app=1#${scene}` });
  await waitFor("!!window.gausswalk && document.querySelector('#loader')?.classList.contains('done')", "the scene", 300000);
  await sleep(3000);

  // 1. Start: in the middle of the map, and which blocks streamed for the first view.
  result.start = await evaluate(`(() => { const g = gausswalk, c = g.viewer.camera.position, m = g.fall.middle();
    return { camera: [c.x, c.y, c.z], middle: [m.x, m.z], backend: g.viewer.aholo.backend,
             blocks: g.viewer.aholo.lodLog.map((l) => l.url.split('/').pop()) }; })()`);
  result.layout = await evaluate(`(() => { const shown = (s) => { const e = document.querySelector(s); return !!e && getComputedStyle(e).display !== 'none' && !e.hidden; };
    return { header: shown('#topbar'), plan: shown('#column-right'), pathBar: shown('#path-bar'), joystick: shown('#joystick'),
             cards: shown('#column'), desktopGate: shown('#desktop-only') }; })()`);
  await shot("01_start");

  // 2. Move to the room farthest from the start (its standing point) and look around: new
  //    blocks must stream in.
  const before = result.start.blocks.length;
  result.farRoom = await evaluate(`(() => { const g = gausswalk, kit = g.poi.baseKit, m = g.fall.middle(); let far = null, best = -1;
    for (const room of kit.rooms) { const xy = room.standing_point?.xy_m; if (!xy) continue;
      const v = kit.floorToViewer([xy[0], xy[1], 0]); const d = Math.hypot(v[0] - m.x, v[2] - m.z);
      if (d > best) { best = d; far = { room: room.label ?? room.id, v }; } }
    g.viewer.camera.position.set(far.v[0], 1, far.v[2]); g.controls.syncFromCamera(); return far.room; })()`);
  for (let k = 0; k < 4; k++) {
    await evaluate(`(() => { const c = gausswalk.viewer.camera; c.rotateY(Math.PI / 2); gausswalk.controls.syncFromCamera(); })()`);
    await sleep(4000);
  }
  result.moved = await evaluate(`(() => { const g = gausswalk, c = g.viewer.camera.position;
    return { camera: [c.x, c.y, c.z], blocks: g.viewer.aholo.lodLog.map((l) => l.url.split('/').pop()),
             bytes: g.viewer.aholo.lodLog.reduce((s, l) => s + l.bytes, 0) }; })()`);
  result.streamedOnMove = result.moved.blocks.length - before;
  await shot("02_far_side");

  // 3. Plan a route to a place: the "Navigate in AR" button appears with its name.
  const id = await evaluate(`(() => { const kit = gausswalk.poi.baseKit; const p = kit.pois.find((p) => (p.label ?? '').toLowerCase().includes(${JSON.stringify(wanted)})); return p ? p.id : null; })()`);
  result.poi = id;
  result.planned = await evaluate(`gausswalk.director.planPath(${JSON.stringify(id)})`);
  await sleep(1500);
  result.arButton = await evaluate(`(() => { const b = document.querySelector('.ar-button'); return b && !b.hidden ? b.textContent.trim() : null; })()`);
  await shot("03_route");
} catch (error) {
  result.error = String(error);
  await shot("error").catch(() => {});
} finally {
  result.console = log.slice(0, 30);
  writeFileSync(join(outDir, "check.json"), JSON.stringify(result, null, 1));
  console.log(JSON.stringify({ ...result, start: { ...result.start, blocks: result.start?.blocks?.length }, moved: { ...result.moved, blocks: result.moved?.blocks?.length } }, null, 1));
  socket.close();
  chrome.kill();
  process.exit(result.error ? 1 : 0);
}
