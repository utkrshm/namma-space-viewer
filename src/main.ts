// Page wiring: the full-screen viewer, scene picker and loading screen, the auto-hiding header,
// free fly and follow-path modes, the plan, and the keys (see src/ui/keymap.ts for the keymap).

import "./style.css";
import "./ui/ui.css";
import * as THREE from "three";
import { ASSET_BASE, loadIndex, loadNavBundle, loadScene, sceneUrl, type SceneMeta, type SceneSummary } from "./assets";
import { CaptureTrack } from "./capture-track";
import { SplatIntro } from "./meshview/intro";
import { FlyControls } from "./controls";
import { OutOfMapFall } from "./fall";
import { Minimap } from "./minimap";
import { PoiLayer } from "./poi";
import { NavDirector } from "./nav/director";
import { ROUTE_COLOUR } from "./nav/route-colour";
import { PathBar } from "./path/bar";
import { PathPlayer } from "./path/player";
import { pathStops } from "./path/stops";
import { AddHud } from "./ui/add-hud";
import { HeaderReveal } from "./ui/header";
import { checkEditMode } from "./edit-mode";
import { FirstHint } from "./ui/hint";
import { Joystick } from "./ui/joystick";
import { ControlsCard } from "./ui/keymap";
import { Loader } from "./ui/loader";
import { PlanMenu } from "./ui/plan-menu";
import { SearchOverlay } from "./ui/search";
import { Viewer } from "./viewer";
import type { BundleRoom } from "./rooms/model";
import { MeshCollider } from "./rooms/collision";
import { WalkableArea, type Boundary } from "./walkable";

// The phone app (`?app=1`, opened by the Android app's WebView): the same viewer in a phone
// layout (src/app/app.css). No header, scene picker, plan, capture-path bar or keymap; the scene
// streams as chunk LOD when it has a bundle; the visitor starts in the middle of the map; a
// planned route can be handed to the AR screen (src/app/bridge.ts).
const APP = new URLSearchParams(location.search).has("app");
document.body.classList.toggle("app", APP);
/** Chunk LOD settings: `?budget=` splats drawn at once (default 1.2 M in the app). Blocks outside
 * the view stay loaded within the budget, so turning around does not reload them (`?cull=1`
 * unloads them instead; on the emulator that left black gaps for seconds: 12 % of frames against
 * 4 %, outputs/arnav/demo). */
const LOD_PARAMS = new URLSearchParams(location.search);
const LOD = {
  maxBudget: Number(LOD_PARAMS.get("budget") ?? 1_200_000),
  movingMinLevel: 2,
  frustumCulling: LOD_PARAMS.get("cull") === "1",
};

// Scene opened when the URL has no #<scene-id>.
const DEFAULT_SCENE = "house";
const FREE_FOV = 62;
const FOV_RESPONSE = 6;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const ui = {
  viewport: $("viewport"),
  topbar: $("topbar"),
  sceneButton: $<HTMLButtonElement>("scene-button"),
  sceneTitle: $("scene-title"),
  sceneList: $<HTMLUListElement>("scene-list"),
  loader: $("loader"),
  error: $("error"),
  minimap: $<HTMLCanvasElement>("minimap"),
  columnCards: $("column-cards"),
  controlsButton: $<HTMLButtonElement>("controls-button"),
};

// Aholo draws the splat under a transparent three.js overlay (src/viewer.ts).
const viewer = new Viewer(ui.viewport);
const controls = new FlyControls(viewer.camera, viewer.canvas);
const intro = new SplatIntro(viewer);
const minimap = new Minimap(ui.minimap);
const player = new PathPlayer(viewer.camera);
const loader = new Loader(ui.loader, {
  title: $("loader-title"),
  fill: $("loader-fill"),
  status: $("loader-status"),
  bar: ui.loader.querySelector<HTMLElement>(".loader-bar")!,
});
const hint = new FirstHint();
const header = new HeaderReveal(ui.topbar, $("header-hotzone"), () => !ui.sceneList.hidden);

// Free fly is bounded by the scene's mesh when it has one, else by the building outline.
let walkableBoundary: WalkableArea | null = null;
let meshBoundary: Boundary | null = null;
const poi = new PoiLayer({
  viewport: ui.viewport,
  viewer,
  controls,
  freeMode: () => leavePath(),
  column: ui.columnCards,
  // A failed plan opens the Walk to card, which says why.
  walkTo: (id) => {
    if (!director.goTo(id)) openRouteCard();
  },
  planPath: (id) => {
    if (!director.planPath(id)) openRouteCard();
  },
  setBoundary: (boundary) => {
    meshBoundary = boundary;
    const mesh = boundary as { triangles?: Float32Array; allTriangles?: Float32Array } | null;
    director.setMesh(mesh?.triangles ?? null, boundary instanceof MeshCollider ? boundary : null);
    poi.setOccluder(mesh?.allTriangles ?? mesh?.triangles ?? null);
    viewer.setPickTriangles(mesh?.allTriangles ?? mesh?.triangles ?? null);
    controls.area = meshBoundary ?? walkableBoundary;
  },
});
const director = new NavDirector(viewer, controls, minimap, ui.columnCards, {
  ensureFreeMode: () => leavePath(),
});

poi.onKitChange = (kit) => director.useKit(kit);
// Leaving the scanned floor: the camera falls and comes back in the middle of the map (src/fall.ts).
const fall = new OutOfMapFall({
  viewer,
  controls,
  intro,
  kit: () => poi.baseKit,
  bounds: () => state.meta?.bounds ?? null,
  outline: () => walkableBoundary,
  // Not while the path, a walk or a fly-to moves the camera (a paused path the user left counts as free fly).
  canFall: () => controls.enabled && !(player.active && player.isAttached) && !director.isWalking && !poi.flying && !intro.active,
});
const controlsCard = new ControlsCard(ui.controlsButton);
const search = new SearchOverlay({
  rows: (query) => poi.searchRows(query),
  choose: (id) => poi.choose(id),
});
const addHud = new AddHud({
  onName: (label) => void finishAdd(label),
  onCancel: () => {
    poi.cancelPlacing();
    addHud.hide();
  },
});
const roomOf = (id: string | null) => poi.baseKit?.rooms.find((room) => room.id === id) as (BundleRoom | undefined);
const pathBar = new PathBar($("path-bar"), player, {
  togglePlay: () => playPause(),
  previous: () => {
    if (!player.active) enterPath();
    player.previous();
  },
  next: () => {
    if (!player.active) enterPath();
    player.next();
  },
  seek: (t) => {
    if (!player.active) enterPath();
    player.seek(t);
  },
  roomName: (id) => roomOf(id)?.label ?? "Capture path",
  roomPicture: (id) => {
    const picture = roomOf(id)?.room_images?.[0]?.thumbnail;
    return picture && state.meta ? `${ASSET_BASE}/${state.meta.id}/${picture}` : null;
  },
});
new Joystick($("joystick"), (up, right) => controls.setTurnStick(up, right));

// The Rooms and Walk to cards start folded to their title line; click the title to open one.
// The rest of the card goes in a wrapper whose height eases open and shut (ui.css, .card-fold).
// Other code opens a card by removing `folded` (a planned route opens Walk to), so the
// title's aria-expanded and the body's inert follow the class, not the click.
function foldable(card: HTMLElement): void {
  const head = card.querySelector<HTMLElement>(":scope > .card-head");
  if (!head) return;
  const fold = document.createElement("div");
  const inner = document.createElement("div");
  const body = document.createElement("div");
  fold.className = "card-fold";
  inner.className = "card-fold-inner";
  body.className = "card-fold-body";
  body.append(...[...card.children].filter((child) => child !== head));
  inner.append(body);
  fold.append(inner);
  card.append(fold);

  card.classList.add("foldable", "folded");
  head.setAttribute("role", "button");
  head.tabIndex = 0;
  const sync = () => {
    const folded = card.classList.contains("folded");
    head.setAttribute("aria-expanded", String(!folded));
    fold.inert = folded;
  };
  new MutationObserver(sync).observe(card, { attributes: true, attributeFilter: ["class"] });
  sync();
  const toggle = () => card.classList.toggle("folded");
  head.addEventListener("click", toggle);
  head.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    toggle();
  });
}
ui.columnCards.querySelectorAll<HTMLElement>(".card").forEach(foldable);

// The floating interface scales with the window: 1 at 1440 × 900, down to 0.7 at 800 × 600, up
// to 1.25 on large screens. Below 800 × 600 a "use a desktop" screen covers the page (CSS).
// The route colour is defined once (src/nav/route-colour.ts); CSS (the plan legend) reads it here.
document.documentElement.style.setProperty("--route", ROUTE_COLOUR);

function scaleUi(): void {
  // On the phone CSS pixels are already device-independent: no scaling.
  if (APP) {
    document.documentElement.style.setProperty("--ui", "1");
    return;
  }
  const scale = Math.min(Math.max(Math.min(innerWidth / 1440, innerHeight / 900), 0.7), 1.25);
  document.documentElement.style.setProperty("--ui", scale.toFixed(3));
}
window.addEventListener("resize", scaleUi);
scaleUi();
// A planned route opens the Walk to card.
window.addEventListener("nav:route", () => openRouteCard());

const state = {
  scenes: [] as SceneSummary[],
  sceneId: "",
  meta: null as SceneMeta | null,
  track: null as CaptureTrack | null,
  loadToken: 0,
};

// ── Scene picker ───────────────────────────────────────────────────────

function renderPicker(): void {
  ui.sceneList.replaceChildren(
    ...state.scenes.map((scene) => {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.className = "picker-option";
      button.setAttribute("role", "option");
      button.setAttribute("aria-selected", String(scene.id === state.sceneId));
      button.innerHTML = `
        <img src="${ASSET_BASE}/${scene.poster}" alt="" loading="lazy" />
        <span class="option-title"></span>`;
      button.querySelector(".option-title")!.textContent = scene.title;
      button.addEventListener("click", () => {
        closePicker();
        location.hash = scene.id;
      });
      item.append(button);
      return item;
    }),
  );
}

function openPicker(): void {
  renderPicker();
  ui.sceneList.hidden = false;
  ui.sceneButton.setAttribute("aria-expanded", "true");
  ui.sceneList.querySelector<HTMLButtonElement>("[aria-selected=true]")?.focus();
}

function closePicker(): void {
  ui.sceneList.hidden = true;
  ui.sceneButton.setAttribute("aria-expanded", "false");
  header.scheduleHide(1200);
}

ui.sceneButton.addEventListener("click", (event) => {
  event.stopPropagation();
  if (ui.sceneList.hidden) openPicker();
  else closePicker();
});
document.addEventListener("click", (event) => {
  if (!ui.sceneList.hidden && !ui.sceneList.contains(event.target as Node)) closePicker();
});

// ── Loading ────────────────────────────────────────────────────────────

function showError(message: string): void {
  ui.error.textContent = message;
  ui.error.hidden = false;
}

async function openScene(id: string): Promise<void> {
  const summary =
    state.scenes.find((s) => s.id === id) ?? state.scenes.find((s) => s.id === DEFAULT_SCENE) ?? state.scenes[0];
  if (!summary || summary.id === state.sceneId) return;
  const token = ++state.loadToken;

  state.sceneId = summary.id;
  ui.error.hidden = true;
  ui.sceneTitle.textContent = summary.title;
  document.title = `${summary.title} · Gausswalk`;
  // Optional components (e.g. the limitations panel) follow the scene through this event.
  document.body.dataset.scene = summary.id;
  document.body.dataset.sceneTitle = summary.title;
  window.dispatchEvent(new CustomEvent("scene:change", { detail: { id: summary.id, title: summary.title } }));
  header.pin();
  loader.show(summary.title, sceneUrl(summary.id, "poster.jpg"));
  minimap.clear();
  planMenu.close();
  poi.clear();
  search.close();
  addHud.hide();
  controls.area = walkableBoundary = meshBoundary = null;
  intro.stop();
  fall.cancel();
  state.track = null;
  player.setTrack(null, [], 0);

  const { meta, poses } = await loadScene(summary.id);
  if (token !== state.loadToken) return;
  state.meta = meta;
  const track = new CaptureTrack(poses);
  state.track = track;
  player.setTrack(track, pathStops(poses.map((p) => p.t), poses.map(() => null)), meta.start_t);

  const navReady = loadNavBundle(meta).then(
    async (bundle) => {
      if (token !== state.loadToken) return;
      await poi.setScene(meta.id, `${ASSET_BASE}/${meta.id}/`, meta.viewer_from_world, bundle, { meshUrl: meta.mesh?.url, bounds: meta.bounds });
      // Stops along the path: one per room the capture walked through.
      const kit = poi.baseKit;
      if (token !== state.loadToken || !kit) return;
      const rooms = poses.map((p) => kit.roomAt(kit.floorFromViewerPoint([p.p[0], p.p[1], p.p[2]]))?.id ?? null);
      player.setStops(pathStops(poses.map((p) => p.t), rooms));
    },
    (error: unknown) => console.warn("POI data unavailable", error),
  );
  void director.setScene(meta);
  void minimap.setScene(meta.minimap, sceneUrl(meta.id, meta.minimap.url));
  // Until the outline arrives the camera is unconstrained; it starts inside anyway.
  void WalkableArea.load(meta.walkable, sceneUrl(meta.id, meta.walkable.url)).then(
    (area) => {
      if (token !== state.loadToken) return;
      walkableBoundary = area;
      controls.area = meshBoundary ?? area;
    },
    (error: unknown) => console.warn("building outline unavailable; free fly is unconstrained", error),
  );

  // Start free-roaming from the capture camera at start_t, so the first view is a good one.
  // The app starts in the middle of the map instead (the walkable cell nearest the centre of
  // the walkable floor), level, at eye height, once the navigation data is in.
  const start = track.sample(meta.start_t);
  viewer.camera.position.copy(start.position);
  viewer.camera.quaternion.copy(start.quaternion);
  if (APP) {
    await navReady;
    if (token !== state.loadToken) return;
    const middle = fall.middle();
    viewer.camera.position.set(middle.x, 1, middle.z);
    const yaw = new THREE.Euler().setFromQuaternion(start.quaternion, "YXZ").y;
    viewer.camera.quaternion.setFromEuler(new THREE.Euler(0, yaw, 0, "YXZ"));
  }
  viewer.camera.fov = FREE_FOV;
  viewer.camera.updateProjectionMatrix();
  controls.enabled = true;
  controls.syncFromCamera();

  const onProgress = (progress: { phase: string; loaded: number; total: number }) => {
    if (progress.phase === "download" && progress.total > 0) loader.progress(progress.loaded / progress.total);
    else loader.progress(null);
  };
  // The app streams the scene by block and level when the scene has a LOD bundle (`?lod=1` does
  // the same on the site, for checks).
  const lod = (APP || new URLSearchParams(location.search).has("lod")) && meta.lod;
  if (lod) await viewer.loadLod(sceneUrl(meta.id, lod.url), meta.viewer_from_world, LOD, onProgress);
  else await viewer.load(sceneUrl(meta.id, meta.splat.url), meta.viewer_from_world, onProgress);
  if (token !== state.loadToken) return;
  // The splat stays hidden while the loading screen fades; once the page is fully shown, it
  // appears from the camera outwards.
  intro.start(viewer.camera.position, meta.bounds, poi.baseKit?.viewerUnitsPerMetre, { wait: true });
  header.sceneReady();
  await loader.done();
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  if (token !== state.loadToken) return;
  intro.release();
  hint.show();
}

function routeFromHash(): void {
  const id = decodeURIComponent(location.hash.replace(/^#\/?/, ""));
  openScene(id).catch((error: unknown) => {
    console.error(error);
    showError(`Could not load this scene: ${error instanceof Error ? error.message : String(error)}`);
  });
}

// ── Free fly and the capture path ──────────────────────────────────────

/** Turn follow-path on: ease onto the path at its current time and play. */
function enterPath(): void {
  director.stop();
  poi.cancelFlight();
  controls.enabled = false;
  player.enter();
}

/** Back to free fly from wherever the camera is. */
function leavePath(): void {
  director.stop();
  if (player.active) player.exit();
  controls.enabled = true;
  controls.syncFromCamera();
}

function togglePath(): void {
  if (player.active) leavePath();
  else enterPath();
}

function playPause(): void {
  if (!player.active) {
    enterPath();
    return;
  }
  if (!player.playing) {
    director.stop();
    poi.cancelFlight();
    controls.enabled = false;
  }
  player.toggle();
  if (!player.playing && !player.isAttached) controls.enabled = true;
}

// Any free-fly input takes the camera back: it stops a walk or a fly-to and pauses the path.
controls.onInput = () => {
  hint.dismiss();
  header.firstMove();
  director.stop();
  poi.cancelFlight();
  if (player.active && player.isAttached) {
    player.detach();
    controls.enabled = true;
    controls.syncFromCamera();
  }
};
// A click on a label, or one that closes the label menu, does not start mouse look.
controls.clickTaken = () => poi.takeClick();
player.onChange = () => pathBar.update();

/** Move the camera to a plan point (viewer x, z), kept inside the allowed area. */
function jumpTo(x: number, z: number): void {
  leavePath();
  poi.cancelFlight();
  const spot = controls.area ? controls.area.nearest(x, z) : { x, z };
  viewer.camera.position.x = spot.x;
  viewer.camera.position.z = spot.z;
  if (viewer.camera.position.y < 0.3 || viewer.camera.position.y > 1.6) viewer.camera.position.y = 1;
  controls.syncFromCamera();
}

// The plan: a drag moves you along; a click asks "Walk here" or "Jump here" (src/ui/plan-menu.ts);
// a Shift-click plans the walk at once.
const planMenu = new PlanMenu();
minimap.onTeleport = (x, z) => {
  planMenu.close();
  jumpTo(x, z);
};
minimap.onChoose = (x, z, clientX, clientY) => {
  const { place, room } = director.describePlanPoint(x, z);
  minimap.pin = { x, z };
  planMenu.open(clientX, clientY, {
    title: place ?? (room ? `A spot in ${room}` : "This spot"),
    walkLabel: place ? `Walk to ${place}` : "Walk here",
    onWalk: () => {
      // No route: open the Walk to card, which says why.
      if (!director.walkToPlanPoint(x, z)) openRouteCard();
    },
    onJump: () => jumpTo(x, z),
    onClose: () => (minimap.pin = null),
  });
};

function openRouteCard(): void {
  ui.columnCards.querySelector(".card-route")?.classList.remove("folded");
}

/** G and R: open or fold a card of the left column (Walk to, Rooms); opening gives the mouse back. */
function toggleCard(selector: string): void {
  const card = ui.columnCards.querySelector<HTMLElement>(selector);
  if (!card || card.hidden) return;
  const open = card.classList.toggle("folded") === false;
  if (open) controls.setLooking(false);
}

// ── Adding a place (+) ─────────────────────────────────────────────────

function startAdd(): void {
  controls.setLooking(false);
  search.close();
  controlsCard.toggle(false);
  poi.startAdd();
}

poi.onAddState = (stage, detail) => {
  if (stage === "picking") addHud.picking(detail?.label);
  else if (stage === "naming") addHud.naming();
  else addHud.hide();
};

async function finishAdd(label: string): Promise<void> {
  addHud.saving();
  const result = await poi.finishAdd(label);
  if (!result) {
    addHud.hide();
    return;
  }
  if (result.savedTo === "file") addHud.done(`"${result.poi.label}" was saved to this scene's pois.json.`, true);
  else addHud.done(`"${result.poi.label}" is kept in this browser only (${result.reason ?? "no file access"}). Export to share it.`, false);
}

// ── Keys ───────────────────────────────────────────────────────────────

function isTyping(event: KeyboardEvent): boolean {
  const target = event.target as HTMLElement;
  return target.isContentEditable || ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName);
}

window.addEventListener("keydown", (event) => {
  if (event.ctrlKey || event.metaKey || event.altKey) return;

  if (event.key === "Escape") {
    if (search.isOpen) search.close();
    else if (controlsCard.isOpen) controlsCard.toggle(false);
    else if (poi.adding) {
      poi.cancelPlacing();
      addHud.hide();
    } else if (!planMenu.isOpen) {
      // Nothing else to close: drop the route and the destination.
      director.clear();
    }
    closePicker();
    return;
  }
  if (isTyping(event)) return;

  if (event.key === "?") {
    event.preventDefault();
    controls.setLooking(false);
    controlsCard.toggle();
  } else if (search.isOpen || controlsCard.isOpen) {
    return;
  } else if (event.code === "KeyF") {
    event.preventDefault();
    controls.setLooking(false);
    search.show();
  } else if (event.key === "+" || event.code === "NumpadAdd") {
    event.preventDefault();
    startAdd();
  } else if (event.code === "KeyL") {
    poi.setPlacesVisible(!poi.placesVisible);
  } else if (event.code === "KeyG") {
    toggleCard(".card-route");
  } else if (event.code === "KeyR") {
    toggleCard(".card-rooms");
  } else if (event.code === "KeyC") {
    togglePath();
  } else if (event.code === "KeyP") {
    event.preventDefault();
    playPause();
  }
});

// ── Per-frame update ───────────────────────────────────────────────────

let hudClock = 0;

viewer.onFrame((deltaTime) => {
  const camera = viewer.camera;
  // Free roam (not following the capture path): the path bar waits below the screen and comes
  // up with the header (ui.css, body.free-roam).
  document.body.classList.toggle("free-roam", !(player.active && player.isAttached));

  if (!player.update(deltaTime)) {
    director.update(deltaTime);
    controls.update(deltaTime);
  }
  fall.update(deltaTime);
  if (Math.abs(camera.fov - FREE_FOV) > 0.01) {
    camera.fov += (FREE_FOV - camera.fov) * (1 - Math.exp(-FOV_RESPONSE * deltaTime));
    camera.updateProjectionMatrix();
  }

  intro.update(deltaTime);
  poi.update(deltaTime);
  minimap.draw(camera);

  hudClock += deltaTime;
  if (hudClock > 0.1) {
    hudClock = 0;
    pathBar.update();
  }
});

// ── Start ──────────────────────────────────────────────────────────────

// ── Optional components: comment a line out to remove that component ─────

// void import("./limitations").then(({ mountLimitations }) => mountLimitations(ui.viewport));

async function start(): Promise<void> {
  // Asked once; menus and the controls card read the answer when they open.
  void checkEditMode();
  try {
    state.scenes = await loadIndex();
  } catch (error) {
    showError(`Could not load the scene list (${error instanceof Error ? error.message : error}).`);
    return;
  }
  window.addEventListener("hashchange", routeFromHash);
  routeFromHash();
}

if (APP) void import("./app/bridge").then(({ mountAppBridge }) => mountAppBridge());

// Handle for the browser checks in tests/browser (they read the camera and call `pick`).
(window as unknown as { gausswalk: object }).gausswalk = { viewer, controls, poi, player, director, minimap, intro, fall, THREE };

void start();
