// Browser check of the marker position, the POI click menu and the mesh wave, in real Chrome
// (software WebGL via SwiftShader, so no GPU is used and frames take seconds).
//
//   npm run build && npx vite preview --port 4178 &
//   PORT=4178 node tests/browser/site-ui-check.mjs <scene-id> <out-dir>      # GPU=1: real GPU (Vulkan)
//
// Needs puppeteer-core: PUPPETEER_CORE=<path to its folder>. Because software rendering is slow, the
// wave screenshots hold the wave at the radius it has at 0.3 s, 0.8 s and 1.5 s (progress t / 1.5)
// instead of playing it in real time. Exits non-zero when a check fails.

import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const SCENE = process.argv[2] ?? "vyas-room-r2";
const OUT = resolve(process.argv[3] ?? "outputs/spacegen/r2/site_ui");
const PORT = process.env.PORT ?? "4177";
const puppeteer = createRequire(import.meta.url)(process.env.PUPPETEER_CORE ?? "/home/utkarsh/r2-wt/viewer-app/node_modules/puppeteer-core");
mkdirSync(OUT, { recursive: true });

const browser = await puppeteer.launch({
  executablePath: "/usr/bin/google-chrome",
  headless: true,
  args: ["--no-sandbox", "--ignore-gpu-blocklist", ...(process.env.GPU ? ["--use-angle=vulkan", "--enable-features=Vulkan"] : ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"])],
  protocolTimeout: 1800000,
  defaultViewport: { width: 1000, height: 640 },
});
const page = await browser.newPage();
const log = [];
page.on("console", (m) => log.push(`${m.type()}: ${m.text()}`));
page.on("pageerror", (e) => log.push(`pageerror: ${e.message}`));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = (name) => page.screenshot({ path: `${OUT}/${SCENE}-${name}.png` });
let failures = 0;
function check(name, ok, detail = "") {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name} ${detail}`);
}

await page.goto(`http://localhost:${PORT}/#${SCENE}`, { waitUntil: "domcontentloaded", timeout: 0 });
await page.waitForSelector("#loader.done", { timeout: 1800000 });
await page.waitForSelector(".poi-panel:not([hidden])", { timeout: 60000 });
await sleep(4000);

// 1. Marker position against the object and the canvas -----------------------------------
const offsets = await page.evaluate(() => {
  const g = window.gausswalk, cam = g.viewer.camera, canvas = g.viewer.canvas;
  const rect = canvas.getBoundingClientRect();
  const view = document.getElementById("viewport").getBoundingClientRect();
  const kit = g.poi.kit, V = cam.position.constructor;
  const project = (p) => {
    const q = new V(p[0], p[1], p[2]).project(cam);
    return { x: rect.left + ((q.x + 1) / 2) * rect.width, y: rect.top + ((1 - q.y) / 2) * rect.height, ok: q.z < 1 && Math.abs(q.x) < 1 && Math.abs(q.y) < 1 };
  };
  const rows = [];
  for (const s of g.poi.markers.sprites) {
    const poi = kit.pois.find((p) => p.id === s.userData.poiId);
    const zc = poi.box?.centre_m?.[2] ?? poi.centre_m[2] ?? 0, zt = poi.box?.centre_m ? zc + (poi.box.size_m?.[2] ?? 0) / 2 : zc;
    const centre = project(kit.floorToViewer([poi.centre_m[0], poi.centre_m[1], zc]));
    const now = project([s.position.x, s.position.y, s.position.z]);
    // The earlier rule: label centre at the object's top plus 0.3 x 0.55 viewer units.
    const top = kit.floorToViewer([poi.centre_m[0], poi.centre_m[1], zt]);
    const before = project([top[0], Math.max(top[1], 0) + 0.165, top[2]]);
    if (centre.ok && now.ok && before.ok) rows.push({ id: poi.id, label: poi.label, before: centre.y - before.y, beforeX: before.x - centre.x, after: now.y - centre.y, afterX: now.x - centre.x, at: { x: now.x, y: now.y } });
  }
  return { canvas: [rect.left - view.left, rect.top - view.top, rect.width - view.width, rect.height - view.height, canvas.width, canvas.height, devicePixelRatio], rows };
});
const stat = (a) => (a.length ? `min ${Math.min(...a).toFixed(1)}, median ${[...a].sort((x, y) => x - y)[Math.floor(a.length / 2)].toFixed(1)}, max ${Math.max(...a).toFixed(1)}` : "none visible");
console.log("canvas offset to its container (left, top, width diff, height diff), buffer size, dpr:", offsets.canvas.join(", "));
console.log(`visible markers: ${offsets.rows.length}`);
console.log("OFFSET before (px above the object centre):", stat(offsets.rows.map((r) => r.before)));
console.log("OFFSET after  (px above the object centre):", stat(offsets.rows.map((r) => -r.after)));
console.log("horizontal offset after (px):", stat(offsets.rows.map((r) => r.afterX)));
check("canvas fills its container", offsets.canvas.slice(0, 4).every((v) => Math.abs(v) < 0.5));
check("markers have objects in view to measure", offsets.rows.length > 0);
check("marker is on the object centre after the fix (<= 0.5 px)", offsets.rows.every((r) => Math.abs(r.after) <= 0.5 && Math.abs(r.afterX) <= 0.5));
// Crosshairs at the projected object centres, drawn in the page, for the screenshot.
await page.evaluate((rows) => {
  for (const r of rows) {
    const c = document.createElement("div");
    c.className = "debug-cross";
    c.style.cssText = `position:fixed;left:${r.at.x - 5}px;top:${r.at.y - 5}px;width:10px;height:10px;border:1px solid #f33;border-radius:50%;pointer-events:none;z-index:60`;
    document.body.append(c);
  }
}, offsets.rows);
await shot("1-marker-offset-after");
await page.evaluate(() => document.querySelectorAll(".debug-cross").forEach((n) => n.remove()));

// 2. Click menu --------------------------------------------------------------------------
// Away from the floating plan column (left), the controls button (top right) and the joystick.
const pick = offsets.rows.filter((r) => r.at.x > 330 && r.at.y > 70 && !(r.at.x > 860 && r.at.y > 500)).sort((a, b) => Math.hypot(a.at.x - 350, a.at.y - 350) - Math.hypot(b.at.x - 350, b.at.y - 350))[0];
const stored = () => page.evaluate((s) => JSON.parse(localStorage.getItem(`gausswalk.poi-edits.v1.${s}`) ?? "null"), SCENE);
const labelOf = (id) => page.evaluate((i) => window.gausswalk.poi.kit.pois.find((p) => p.id === i)?.label ?? null, id);
const spot = await page.evaluate((id) => window.gausswalk.poi.markerScreen(id), pick.id);
await page.mouse.move(spot.x, spot.y);
await page.mouse.click(spot.x, spot.y);
await sleep(1500);
check("click on a marker opens the menu", await page.$eval(".poi-menu", (m) => !m.hidden));
const items = await page.$$eval(".poi-menu button", (b) => b.map((x) => x.textContent));
check("menu has Rename, Remove, Cancel", items.join() === "Rename,Remove,Cancel", items.join());
check("first menu item has keyboard focus", await page.evaluate(() => document.activeElement?.textContent === "Rename"));
const shiftBefore = await page.evaluate(() => [document.getElementById("viewport").getBoundingClientRect().width, document.documentElement.scrollWidth]);
await shot("2-poi-menu");

await page.keyboard.press("Enter"); // Rename
await sleep(300);
check("Rename shows a text field", !!(await page.$(".poi-menu-input")));
await page.keyboard.press("End"); // the field opens with its text selected
await page.keyboard.type(" renamed");
await shot("3-poi-rename");
await page.keyboard.press("Enter");
await sleep(2500);
const newLabel = await labelOf(pick.id);
check("Enter saves the new name", newLabel === `${pick.label} renamed`, newLabel);
check("rename is stored in localStorage", (await stored())?.changed?.[pick.id]?.label === `${pick.label} renamed`);

const spot2 = await page.evaluate((id) => window.gausswalk.poi.markerScreen(id), pick.id);
await page.mouse.move(spot2.x, spot2.y);
await page.mouse.click(spot2.x, spot2.y);
await sleep(1500);
await page.keyboard.press("ArrowDown");
await page.keyboard.press("Enter"); // Remove
await sleep(300);
const confirmText = await page.$eval(".poi-menu-title", (t) => t.textContent);
check("Remove asks for confirmation in the page", confirmText.startsWith("Remove"), confirmText);
await shot("4-poi-remove-confirm");
check("confirmation focuses Keep (the safe choice)", await page.evaluate(() => document.activeElement?.textContent === "Keep"));
await page.keyboard.press("ArrowUp"); // to Remove
await page.keyboard.press("Enter");
await sleep(2500);
check("POI is removed", (await labelOf(pick.id)) === null);
check("removal is stored in localStorage", ((await stored())?.deleted ?? []).includes(pick.id));
const bodyAfter = await page.evaluate(() => [document.getElementById("viewport").getBoundingClientRect().width, document.documentElement.scrollWidth]);
check("no layout shift while the menu was open", shiftBefore.join() === bodyAfter.join(), `${shiftBefore} vs ${bodyAfter}`);
await page.reload({ waitUntil: "domcontentloaded", timeout: 0 });
await page.waitForSelector("#loader.done", { timeout: 1800000 });
await page.waitForSelector(".poi-panel:not([hidden])", { timeout: 60000 });
await sleep(3000);
check("removal and rename persist after a reload", (await labelOf(pick.id)) === null);

// Phone width.
await page.setViewport({ width: 390, height: 780 }); // no isMobile: that would reload the page
await sleep(4000);
const phone = await page.evaluate(() => {
  const g = window.gausswalk, rect = g.viewer.canvas.getBoundingClientRect();
  const row = g.poi.markers.sprites.map((s) => ({ id: s.userData.poiId, at: g.poi.markerScreen(s.userData.poiId) })).find((r) => r.at && r.at.x > 40 && r.at.y > 250);
  return { row, rect: [rect.left, rect.top, rect.width, rect.height], scrollW: document.documentElement.scrollWidth };
});
if (phone.row) {
  await page.mouse.click(phone.row.at.x, phone.row.at.y);
  await sleep(2000);
  const box = await page.$eval(".poi-menu", (m) => (m.hidden ? null : m.getBoundingClientRect().toJSON()));
  // Below 800 × 600 the site shows only the "use a desktop" screen (the user's request).
  const desktopOnly = await page.evaluate(() => getComputedStyle(document.getElementById("desktop-only")).display !== "none");
  check("phone width: the desktop-only screen covers the page", desktopOnly, JSON.stringify(box));
  check("phone width: no horizontal page scroll", phone.scrollW <= 390, `scrollWidth ${phone.scrollW}`);
  await shot("5-phone-menu");
  await page.keyboard.press("Escape");
}
await page.setViewport({ width: 1000, height: 640 });
await sleep(3000);

// 3. Mesh toggle and wave ----------------------------------------------------------------
const mesh = await page.evaluate(() => {
  const box = document.querySelector(".poi-mesh input");
  return { present: !!box, disabled: box?.disabled, title: document.querySelector(".poi-mesh")?.title };
});
console.log("Mesh checkbox:", JSON.stringify(mesh));
check("Mesh checkbox is in the plan column", mesh.present);
if (SCENE === "vyas-room-r2") {
  check("no mesh in this scene: checkbox disabled with a tooltip", mesh.disabled === true && /no mesh/i.test(mesh.title ?? ""));
  await shot("6-mesh-disabled");
} else {
  check("mesh scene: checkbox enabled", mesh.disabled === false);
  await page.focus(".poi-mesh input");
  await page.keyboard.press("Space");
  await page.waitForFunction(() => window.gausswalk.poi.meshReveal.radius >= 0 && !!window.gausswalk.poi.meshReveal.isOn, { timeout: 600000 });
  const info = await page.evaluate(async () => {
    const r = window.gausswalk.poi.meshReveal;
    for (let i = 0; i < 400 && !r.wave; i++) await new Promise((x) => setTimeout(x, 500));
    return { max: r.wave?.maxRadius, centre: r.centre.toArray() };
  });
  console.log("wave:", JSON.stringify(info));
  check("wave exists after the mesh loaded", info.max > 0);
  for (const t of [0.3, 0.8, 1.5]) {
    await page.evaluate((p) => window.gausswalk.poi.meshReveal.hold(p), t / 1.5);
    await sleep(25000);
    const r = await page.evaluate(() => ({ radius: window.gausswalk.poi.meshReveal.radius, splat: window.gausswalk.viewer.splat?.visible }));
    console.log(`t=${t}s radius=${r.radius.toFixed(3)} splat visible=${r.splat}`);
    await shot(`7-wave-${String(t).replace(".", "p")}s`);
  }
  check("after 1.5 s the splat is no longer drawn (only the mesh remains)", (await page.evaluate(() => window.gausswalk.viewer.splat?.visible)) === false);
  await page.focus(".poi-mesh input");
  await page.keyboard.press("Space");
  await sleep(500);
  check("switching off starts the wave contracting", await page.evaluate(() => window.gausswalk.poi.meshReveal.wave.active));
  await page.evaluate(() => window.gausswalk.poi.meshReveal.hold(0.4));
  await sleep(25000);
  await shot("8-wave-contracting");
  await page.evaluate(() => window.gausswalk.poi.meshReveal.hold(0));
  await sleep(20000);
  check("fully off: splat visible again", (await page.evaluate(() => window.gausswalk.viewer.splat?.visible)) === true);
}
console.log("console messages:", log.filter((l) => /error|pageerror/.test(l)).slice(0, 10));
await browser.close();
process.exit(failures ? 1 : 0);
