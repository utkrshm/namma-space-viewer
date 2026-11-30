// Browser check of the body collision on the New Home scene, in real Chrome on the GPU: the camera
// is put a free step from a table, faces it, and W is held for 4 s. The camera positions are
// recorded every frame, and the closest the body came to the table's mesh triangles is measured
// in Node on the real mesh (the same body definition as tests/collision.test.mjs), not in the page.
//
//   npm run build && npx vite preview --port 4178 &
//   PUPPETEER_CORE=<path to puppeteer-core> node tests/browser/collision-check.mjs <out-dir> [scene-id]
//
// Set BROWSER_GPU=0 to fall back to SwiftShader. Exits non-zero when a check fails.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { createNavKit } from "../../src/nav/kit/navkit.js";
import { distanceSegmentToTriangle } from "../../src/rooms/collision.ts";
import { trianglesFromObject, viewerUnitsPerMetre } from "../../src/rooms/mesh.ts";
import { viewerFromFloorOf } from "../../src/rooms/model.ts";

const OUT = resolve(process.argv[2] ?? "outputs/spacegen/r2/collision");
const SCENE = process.argv[3] ?? "new-home-r2";
const PORT = process.env.PORT ?? "4178";
const BUNDLE_DIR = process.env.ROOMS_BUNDLE ?? new URL("../../../../namma-space-iitb-vyas/outputs/spacegen/r2/rooms_v2/bundle/", import.meta.url).pathname;
const RADIUS_M = 0.1;
const BODY_BOTTOM_M = 0.1;
const BODY_TOP_M = 0.3;
const EYE_M = 1.5;
const puppeteer = createRequire(import.meta.url)(process.env.PUPPETEER_CORE ?? "/home/utkarsh/r2-wt/viewer-app/node_modules/puppeteer-core");
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Geometry from the bundle (Node side) ─────────────────────────────
const bundle = JSON.parse(readFileSync(`${BUNDLE_DIR}/nav_bundle.json`, "utf8"));
const buffer = readFileSync(`${BUNDLE_DIR}/${bundle.mesh.url}`);
const gltf = await new GLTFLoader().parseAsync(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength), "");
const kit = createNavKit(bundle, { viewerFromWorld: bundle.transforms.viewer_from_world, baseUrl: "http://x/" });
const matrix = viewerFromFloorOf(kit);
const triangles = trianglesFromObject(gltf.scene, matrix);
const upm = viewerUnitsPerMetre(matrix);
const floorY = matrix[7];
const toFloor = new THREE.Matrix4().fromArray(matrix).transpose().invert();

const table = bundle.pois.find((p) => p.label === "table");
const tableTriangles = [];
for (let t = 0; t < triangles.length; t += 9) {
  const [x, y, z] = [(triangles[t] + triangles[t + 3] + triangles[t + 6]) / 3, (triangles[t + 1] + triangles[t + 4] + triangles[t + 7]) / 3, (triangles[t + 2] + triangles[t + 5] + triangles[t + 8]) / 3];
  const f = new THREE.Vector3(x, y, z).applyMatrix4(toFloor);
  if (f.z > table.box.size_m[2] + 0.05 || f.z < BODY_BOTTOM_M) continue;
  const fp = table.box.footprint_m;
  let d = Infinity;
  for (let k = 0; k < fp.length; k++) {
    const [ax, ay] = fp[k], [bx, by] = fp[(k + 1) % fp.length];
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy || 1e-12;
    const u = Math.max(0, Math.min(1, ((f.x - ax) * dx + (f.y - ay) * dy) / len2));
    d = Math.min(d, Math.hypot(f.x - ax - u * dx, f.y - ay - u * dy));
  }
  if (d <= 0.25) tableTriangles.push(t);
}

/** Closest distance (metres, body surface excluded) from the body at camera position p to the table. */
function bodyTo(list, p) {
  let best = Infinity;
  const A = {}, B = {}, S = {}, T = {};
  const floorTop = floorY + BODY_BOTTOM_M * upm;
  for (const t of list) {
    // Wholly below the body's lower end is floor, as in the collider.
    if (Math.max(triangles[t + 1], triangles[t + 4], triangles[t + 7]) <= floorTop) continue;
    A.x = B.x = p.x; A.z = B.z = p.z;
    A.y = floorY + BODY_BOTTOM_M * upm;
    B.y = p.y + BODY_TOP_M * upm;
    best = Math.min(best, distanceSegmentToTriangle(triangles, t, A, B, S, T) / upm);
  }
  return best;
}

// Start: a point 1.0 to 1.8 m from the table centre, at eye height, from which a straight walk to the
// table is clear of every other triangle (measured on the real mesh, body as above).
const centre = kit.floorToViewer([table.centre_m[0], table.centre_m[1], 0]);
const tableSet = new Set(tableTriangles);
const boxNear = (x0, x1, z0, z1, pad) => {
  const out = [];
  for (let t = 0; t < triangles.length; t += 9) {
    if (tableSet.has(t)) continue;
    const xMin = Math.min(triangles[t], triangles[t + 3], triangles[t + 6]), xMax = Math.max(triangles[t], triangles[t + 3], triangles[t + 6]);
    const zMin = Math.min(triangles[t + 2], triangles[t + 5], triangles[t + 8]), zMax = Math.max(triangles[t + 2], triangles[t + 5], triangles[t + 8]);
    if (xMax < Math.min(x0, x1) - pad || xMin > Math.max(x0, x1) + pad) continue;
    if (zMax < Math.min(z0, z1) - pad || zMin > Math.max(z0, z1) + pad) continue;
    out.push(t);
  }
  return out;
};
// Rank the start points by how far the straight walk stays from every other triangle; take the best.
let start = null;
let bestClear = -Infinity;
for (const ring of [1.0, 1.4, 1.8]) {
  for (let k = 0; k < 24; k++) {
    const ang = (k * Math.PI) / 12;
    const x = centre[0] + Math.cos(ang) * ring * upm, z = centre[2] + Math.sin(ang) * ring * upm;
    const others = boxNear(x, centre[0], z, centre[2], 0.3 * upm);
    const at = (f) => ({ x: x + (centre[0] - x) * f, y: floorY + EYE_M * upm, z: z + (centre[2] - z) * f });
    if (bodyTo(others, at(0)) < RADIUS_M + 0.05) continue;
    let clear = Infinity;
    for (let i = 1; i <= 40; i++) clear = Math.min(clear, bodyTo(others, at((i / 40) * (1 - 0.6 / ring))));
    console.log(`  candidate ring ${ring} m, angle ${Math.round((ang * 180) / Math.PI)} deg: walk clear of others ${clear.toFixed(3)} m`);
    if (clear > bestClear) {
      bestClear = clear;
      start = { x, z, ring, angle: ang, clear };
    }
  }
}
assert.ok(start, "a free start in front of the table");
const yaw = Math.atan2(-(centre[0] - start.x), -(centre[2] - start.z));
const quaternion = [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)];
console.log(`start ${start.ring.toFixed(1)} m from the table centre (walk clear of other triangles ${start.clear.toFixed(3)} m), eye ${EYE_M} m; mesh triangles ${triangles.length / 9}; table triangles ${tableTriangles.length}`);

// ── Browser ───────────────────────────────────────────────────────────
const browser = await puppeteer.launch({
  executablePath: "/usr/bin/google-chrome",
  headless: true,
  args: [
    "--no-sandbox",
    "--ignore-gpu-blocklist",
    "--enable-webgl",
    ...(process.env.BROWSER_GPU === "0" ? ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] : ["--use-gl=angle", "--use-angle=vulkan", "--enable-features=Vulkan"]),
  ],
  protocolTimeout: 1800000,
  defaultViewport: { width: 1000, height: 640 },
});
const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name} ${detail}`);
};
try {
  const page = await browser.newPage();
  const gpu = await page.evaluate(() => {
    const gl = document.createElement("canvas").getContext("webgl2");
    const info = gl?.getExtension("WEBGL_debug_renderer_info");
    return info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : "unknown";
  });
  await page.goto(`http://localhost:${PORT}/#${SCENE}`, { waitUntil: "domcontentloaded", timeout: 0 });
  await page.waitForSelector("#loader.done", { timeout: 1800000 });
  await page.waitForFunction(() => (window.gausswalk?.controls?.area?.walls?.length ?? 0) > 0, { timeout: 300000 });
  const walls = await page.evaluate(() => window.gausswalk.controls.area.walls.length / 9);
  check("free fly is bounded by the mesh collider", walls > 1000, `(${walls} triangles, GPU: ${gpu})`);

  // Put the camera at the start, facing the table, and stop it there.
  await page.evaluate((p, q) => {
    const { viewer, controls } = window.gausswalk;
    viewer.camera.position.set(p.x, p.y, p.z);
    viewer.camera.quaternion.set(q[0], q[1], q[2], q[3]);
    controls.enabled = true;
    controls.syncFromCamera();
  }, { x: start.x, y: floorY + EYE_M * upm, z: start.z }, quaternion);
  await sleep(1500);

  // Record the camera every frame while W is held.
  await page.evaluate(() => {
    window.__trace = [];
    const tick = () => {
      const p = window.gausswalk.viewer.camera.position;
      window.__trace.push([p.x, p.y, p.z, performance.now()]);
      window.__raf = requestAnimationFrame(tick);
    };
    tick();
  });
  await page.keyboard.down("KeyW");
  await sleep(4000);
  await page.keyboard.up("KeyW");
  await sleep(500);
  const trace = await page.evaluate(() => {
    cancelAnimationFrame(window.__raf);
    return window.__trace;
  });
  const screenshot = resolve(OUT, `collision-${SCENE}.png`);
  await page.screenshot({ path: screenshot });

  // Measure in Node on the real mesh: the closest the body got to the table, and how far it went.
  let closest = Infinity;
  for (const [x, y, z] of trace) closest = Math.min(closest, bodyTo(tableTriangles, { x, y, z }));
  const first = trace[0], last = trace[trace.length - 1];
  const moved = Math.hypot(last[0] - first[0], last[2] - first[2]) / upm;
  const toCentre = Math.hypot(centre[0] - start.x, centre[2] - start.z) / upm;
  const frames = trace.length;
  const fps = frames / ((last[3] - first[3]) / 1000);
  const summary = {
    scene: SCENE,
    gpu,
    frames,
    fps: Number(fps.toFixed(1)),
    startToTableCentreM: Number(toCentre.toFixed(3)),
    walkedM: Number(moved.toFixed(3)),
    closestBodyAxisToTableM: Number(closest.toFixed(4)),
    closestBodySurfaceGapM: Number((closest - RADIUS_M).toFixed(4)),
  };
  writeFileSync(resolve(OUT, `collision-${SCENE}.json`), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary));
  // W stays held for 4 s, so after reaching the table the body slides along its edge (by design);
  // the checks are that it reaches the surface and never goes into the table.
  check("the camera reached the table's surface", closest <= RADIUS_M + 0.03, `(closest body axis ${closest.toFixed(3)} m, radius ${RADIUS_M} m)`);
  check("the body did not go into the table", closest >= RADIUS_M - 0.005, `(surface gap ${(closest - RADIUS_M).toFixed(3)} m)`);
  check("the camera moved toward the table first", moved > 0.2, `(walked ${moved.toFixed(2)} m in total)`);
} finally {
  await browser.close();
}
const failed = results.filter((ok) => !ok).length;
console.log(`${results.length - failed} of ${results.length} checks passed`);
process.exit(failed ? 1 : 0);
