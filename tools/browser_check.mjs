// Drives a local headless Chrome through the guided-walk flow and saves screenshots.
//
//   npx vite preview --host 127.0.0.1 --port 4173 &      (serves dist/ and build/assets/)
//   node tools/browser_check.mjs <scene-id> <out dir> [--poi <label part>] [--id <poi id>] [--size WxH] [--arrival-only] [--plan-only] [--url http://127.0.0.1:4173]
//
// Steps: load the scene, choose a destination, plan the route, start the walk, press a key
// to stop it, start again and let it arrive. Needs Google Chrome; WebGL runs in software
// (SwiftShader), so the frame rate is low and the walk runs in slow motion in wall time.
// Nothing leaves the machine: Chrome only talks to the local server and its own debug port.

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const scene = args[0];
const outDir = args[1];
const flag = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const base = flag("--url", "http://127.0.0.1:4173");
const wanted = flag("--poi", "");
const wantedId = flag("--id", "");
const [width, height] = flag("--size", "1000x640").split("x").map(Number);
const arrivalOnly = args.includes("--arrival-only");
const planOnly = args.includes("--plan-only");
if (!scene || !outDir) throw new Error("usage: browser_check.mjs <scene-id> <out dir> [--poi text] [--url base]");
mkdirSync(outDir, { recursive: true });

const port = 9333;
const profile = mkdtempSync(join(tmpdir(), "nav-check-"));
const chrome = spawn(
  "google-chrome",
  [
    "--headless=new",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "--use-angle=swiftshader",
    "--enable-unsafe-swiftshader",
    "--ignore-gpu-blocklist",
    `--window-size=${width},${height}`,
    "--no-first-run",
    "--disable-extensions",
    "about:blank",
  ],
  { stdio: "ignore" },
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function connect() {
  for (let i = 0; i < 50; i++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = targets.find((t) => t.type === "page");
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
  } else if (message.method === "Runtime.consoleAPICalled") {
    log.push(`[console.${message.params.type}] ${message.params.args.map((a) => a.value ?? a.description).join(" ")}`);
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

async function shot(name) {
  const { data } = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(outDir, `${name}.png`), Buffer.from(data, "base64"));
  console.log(`saved ${name}.png`);
}

async function waitFor(expression, what, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await evaluate(expression)) return;
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const text = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ""`);

try {
  await send("Runtime.enable");
  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `${base}/#${scene}` });

  await waitFor(`document.querySelector("#loader")?.classList.contains("done")`, "the scene to load", 240000);
  await waitFor(`document.querySelectorAll("#route-select option").length > 1`, "the destination list", 30000);
  await sleep(1500);
  await shot("1-loaded");

  // Choose a destination: the first POI whose label contains --poi, else the middle one of the list.
  const chosen = await evaluate(`(() => {
    const select = document.querySelector("#route-select");
    const options = [...select.options].filter((o) => o.value);
    const pick = options.find((o) => o.value === ${JSON.stringify(wantedId)}) ?? options.find((o) => o.textContent.toLowerCase().includes(${JSON.stringify(wanted.toLowerCase())})) ?? options[Math.floor(options.length / 2)];
    select.value = pick.value;
    select.dispatchEvent(new Event("change"));
    return pick.textContent;
  })()`);
  console.log(`destination: ${chosen}`);
  await sleep(1500);
  console.log(`summary: ${await text("#route-summary")}${await text("#route-message")}`);
  await shot("2-route-planned");
  if (!planOnly) {
    if (!arrivalOnly) {
      await evaluate(`document.querySelector("#route-walk").click()`);
      await sleep(4000);
      console.log(`walking: ${await text("#route-summary")}`);
      await shot("3-walking-a");
      await sleep(6000);
      console.log(`walking: ${await text("#route-summary")}`);
      await shot("4-walking-b");

      // Any input stops the walk.
      await send("Input.dispatchKeyEvent", { type: "keyDown", key: "w", code: "KeyW", windowsVirtualKeyCode: 87 });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: "w", code: "KeyW", windowsVirtualKeyCode: 87 });
      await sleep(800);
      const stopHidden = await evaluate(`document.querySelector("#route-stop").hidden`);
      console.log(`after a key press: stop button hidden = ${stopHidden}; ${await text("#route-summary")}`);
      await shot("5-stopped-by-key");
    }

    // Walk (again) and let it arrive. --arrival-only skips the stop test, for slow software rendering.
    // A picture is taken when 60 % and 25 % of the route is left, to see the route ahead.
    await evaluate(`document.querySelector("#route-walk").click()`);
    const total = Number((await text("#route-summary")).match(/([\d.]+) m/)?.[1] ?? 0);
    const marks = [0.6, 0.25];
    const start = Date.now();
    while (Date.now() - start < 1500000 && (await evaluate(`document.querySelector("#route-arrival").hidden`))) {
      const left = Number((await text("#route-summary")).match(/Walking: ([\d.]+) m to go/)?.[1] ?? NaN);
      if (marks.length && left <= total * marks[0]) {
        console.log(`${left} m of ${total} m left`);
        await shot(`5-walk-${Math.round(marks.shift() * 100)}-percent-left`);
      }
      await sleep(500);
    }
    await sleep(1000);
    console.log(`arrived: ${await text("#route-arrival")}`);
    await shot("6-arrived");
  }
} finally {
  console.log(log.slice(-30).join("\n"));
  socket.close();
  chrome.kill();
}
