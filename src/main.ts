// Page wiring: scene picker, loading, camera modes, capture video, minimap and stats.

import "./style.css";
import * as THREE from "three";
import { ASSET_BASE, loadIndex, loadNavBundle, loadScene, sceneUrl, type SceneMeta, type SceneSummary } from "./assets";
import { CaptureTrack, type TrackSample } from "./capture-track";
import { FlyControls } from "./controls";
import { Minimap } from "./minimap";
import { PoiLayer } from "./poi";
import { NavDirector } from "./nav/director";
import { Viewer } from "./viewer";
import { WalkableArea, type Boundary } from "./walkable";

type Mode = "follow" | "free";

// Scene opened when the URL has no #<scene-id>.
const DEFAULT_SCENE = "apartment-1";
const FREE_FOV = 62;
const FOV_RESPONSE = 6;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const ui = {
  viewport: $("viewport"),
  sceneButton: $<HTMLButtonElement>("scene-button"),
  sceneTitle: $("scene-title"),
  sceneList: $<HTMLUListElement>("scene-list"),
  guide: $("frame-guide"),
  wipe: $<HTMLCanvasElement>("wipe"),
  wipeLine: $("wipe-line"),
  wipeControl: $("wipe-control"),
  wipeRange: $<HTMLInputElement>("wipe-range"),
  loader: $("loader"),
  loaderBackdrop: $("loader-backdrop"),
  loaderTitle: $("loader-title"),
  loaderFill: $("loader-fill"),
  loaderStatus: $("loader-status"),
  modeFollow: $<HTMLButtonElement>("mode-follow"),
  modeFree: $<HTMLButtonElement>("mode-free"),
  error: $("error"),
  minimap: $<HTMLCanvasElement>("minimap"),
  video: $<HTMLVideoElement>("video"),
  videoMeta: $("video-meta"),
  play: $<HTMLButtonElement>("play"),
  prevPose: $<HTMLButtonElement>("prev-pose"),
  nextPose: $<HTMLButtonElement>("next-pose"),
  scrub: $<HTMLInputElement>("scrub"),
  time: $("time"),
};

const viewer = new Viewer(ui.viewport);
const controls = new FlyControls(viewer.camera, viewer.canvas);
const minimap = new Minimap(ui.minimap);
// Free fly is bounded by the scene's mesh when it has one, else by the building outline.
let walkableBoundary: Boundary | null = null;
let meshBoundary: Boundary | null = null;
const poi = new PoiLayer({
  viewport: ui.viewport,
  viewer,
  controls,
  minimap,
  freeMode: () => setMode("free"),
  column: document.querySelector<HTMLElement>(".panel")!,
  setBoundary: (boundary) => {
    meshBoundary = boundary;
    controls.area = meshBoundary ?? walkableBoundary;
  },
});
const director = new NavDirector(viewer, controls, minimap, document.querySelector<HTMLElement>(".panel")!, {
  ensureFreeMode: () => setMode("free"),
});

const state = {
  scenes: [] as SceneSummary[],
  sceneId: "",
  meta: null as SceneMeta | null,
  track: null as CaptureTrack | null,
  mode: "free" as Mode,
  /** Media time of the frame the video element is showing (seconds). */
  frameTime: 0,
  capture: null as TrackSample | null,
  loadToken: 0,
};

// ── Formatting ─────────────────────────────────────────────────────────

function formatTime(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds - minutes * 60;
  return `${minutes}:${rest.toFixed(1).padStart(4, "0")}`;
}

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
}

ui.sceneButton.addEventListener("click", (event) => {
  event.stopPropagation();
  if (ui.sceneList.hidden) openPicker();
  else closePicker();
});
document.addEventListener("click", (event) => {
  if (!ui.sceneList.contains(event.target as Node)) closePicker();
});

// ── Loading ────────────────────────────────────────────────────────────

function showLoader(title: string, poster: string): void {
  ui.loaderTitle.textContent = title;
  ui.loaderBackdrop.style.backgroundImage = `url("${poster}")`;
  ui.loaderFill.style.width = "0%";
  ui.loaderFill.classList.remove("indeterminate");
  ui.loaderStatus.textContent = "Fetching scene…";
  ui.loader.classList.remove("done");
}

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
  document.title = `${summary.title} · Video → Digital twin`;
  // Optional components (e.g. the limitations panel) follow the scene through this event.
  document.body.dataset.scene = summary.id;
  document.body.dataset.sceneTitle = summary.title;
  window.dispatchEvent(new CustomEvent("scene:change", { detail: { id: summary.id, title: summary.title } }));
  showLoader(summary.title, sceneUrl(summary.id, "poster.jpg"));
  minimap.clear();
  poi.clear();
  controls.area = walkableBoundary = meshBoundary = null;
  state.track = null;
  state.capture = null;

  const { meta, poses } = await loadScene(summary.id);
  if (token !== state.loadToken) return;
  state.meta = meta;
  state.track = new CaptureTrack(poses);

  ui.videoMeta.textContent = `${meta.video.width}×${meta.video.height} · ${poses.length} poses`;

  // Fetch only the video header until the splat has loaded, so the two downloads do not
  // compete for bandwidth.
  ui.video.preload = "metadata";
  // The capture video is not shown on the site; the card stays hidden and no video is loaded.
  ui.video.currentTime = meta.start_t;
  state.frameTime = meta.start_t;
  ui.scrub.max = String(meta.video.duration_s);

  void loadNavBundle(meta).then(
    (bundle) => {
      if (token === state.loadToken) poi.setScene(meta.id, `${ASSET_BASE}/${meta.id}/`, meta.viewer_from_world, bundle, { meshUrl: meta.mesh?.url, bounds: meta.bounds });
    },
    (error: unknown) => console.warn("POI data unavailable", error),
  );
  void director.setScene(meta);
  void minimap.setScene(meta.minimap, sceneUrl(meta.id, meta.minimap.url), poses);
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
  const start = state.track.sample(meta.start_t);
  viewer.camera.position.copy(start.position);
  viewer.camera.quaternion.copy(start.quaternion);
  setMode("free");

  await viewer.load(sceneUrl(meta.id, meta.splat.url), meta.viewer_from_world, (progress) => {
    if (progress.phase === "download" && progress.total > 0) {
      const share = progress.loaded / progress.total;
      ui.loaderFill.style.width = `${(share * 100).toFixed(1)}%`;
      ui.loaderStatus.textContent = `${Math.round(share * 100)}%`;
    } else {
      ui.loaderFill.classList.add("indeterminate");
      ui.loaderStatus.textContent = "Preparing scene…";
    }
  });
  if (token !== state.loadToken) return;
  ui.loader.classList.add("done");
  ui.video.preload = "auto";
}

function routeFromHash(): void {
  const id = decodeURIComponent(location.hash.replace(/^#\/?/, ""));
  openScene(id).catch((error: unknown) => {
    console.error(error);
    showError(`Could not load this scene: ${error instanceof Error ? error.message : String(error)}`);
  });
}

// ── Camera modes ───────────────────────────────────────────────────────

function setMode(mode: Mode): void {
  director.stop();
  state.mode = mode;
  controls.enabled = mode === "free";
  if (mode === "free") controls.syncFromCamera();

  ui.modeFollow.setAttribute("aria-checked", String(mode === "follow"));
  ui.modeFree.setAttribute("aria-checked", String(mode === "free"));
  ui.guide.hidden = mode !== "follow";
  ui.wipeControl.classList.toggle("off", mode !== "follow");
}

controls.onInput = () => {
  director.stop();
  if (state.mode === "follow") setMode("free");
};
ui.modeFollow.addEventListener("click", () => setMode("follow"));
ui.modeFree.addEventListener("click", () => setMode("free"));

minimap.onTeleport = (x, z) => {
  director.stop();
  if (state.mode === "follow") setMode("free");
  const spot = controls.area ? controls.area.nearest(x, z) : { x, z };
  viewer.camera.position.x = spot.x;
  viewer.camera.position.z = spot.z;
  if (viewer.camera.position.y < 0.3 || viewer.camera.position.y > 1.6) viewer.camera.position.y = 1;
};

/**
 * The largest box of the capture's aspect ratio that fits the viewport. The camera's
 * vertical FOV is widened so that this box spans exactly the capture's FOV.
 */
function layoutGuide(sample: TrackSample): void {
  const width = ui.viewport.clientWidth;
  const height = ui.viewport.clientHeight;
  const margin = 0.92;
  let boxHeight = height * margin;
  let boxWidth = boxHeight * sample.aspect;
  if (boxWidth > width * margin) {
    boxWidth = width * margin;
    boxHeight = boxWidth / sample.aspect;
  }

  ui.guide.style.width = `${boxWidth}px`;
  ui.guide.style.height = `${boxHeight}px`;

  const halfTan = Math.tan(THREE.MathUtils.degToRad(sample.fov) / 2) * (height / boxHeight);
  viewer.camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(halfTan));
  viewer.camera.updateProjectionMatrix();
}

// ── Compare wipe: the capture video drawn over the left part of the frame guide ──

function drawWipe(): void {
  const share = Number(ui.wipeRange.value) / 100;
  ui.guide.classList.toggle("comparing", share > 0);
  ui.wipeLine.style.display = share > 0 && share < 1 ? "block" : "none";
  ui.wipeLine.style.left = `${share * 100}%`;
  ui.wipe.style.clipPath = `inset(0 ${(1 - share) * 100}% 0 0)`;
  if (share <= 0 || ui.video.readyState < 2) return;

  const width = ui.guide.clientWidth;
  const height = ui.guide.clientHeight;
  const dpr = Math.min(window.devicePixelRatio, 2);
  if (ui.wipe.width !== Math.round(width * dpr)) ui.wipe.width = Math.round(width * dpr);
  if (ui.wipe.height !== Math.round(height * dpr)) ui.wipe.height = Math.round(height * dpr);

  // Cover-fit: the web video and the undistorted capture frame differ slightly in aspect.
  const context = ui.wipe.getContext("2d")!;
  const { videoWidth, videoHeight } = ui.video;
  const scale = Math.max(ui.wipe.width / videoWidth, ui.wipe.height / videoHeight);
  const drawWidth = videoWidth * scale;
  const drawHeight = videoHeight * scale;
  context.drawImage(ui.video, (ui.wipe.width - drawWidth) / 2, (ui.wipe.height - drawHeight) / 2, drawWidth, drawHeight);
}

// ── Video ──────────────────────────────────────────────────────────────

function currentVideoTime(): number {
  // While playing, the continuous clock gives smooth camera motion; while paused, the time
  // of the presented frame keeps the render matched to exactly what the video shows.
  return ui.video.paused ? state.frameTime : ui.video.currentTime;
}

function trackFrames(): void {
  if (!("requestVideoFrameCallback" in HTMLVideoElement.prototype)) {
    ui.video.addEventListener("timeupdate", () => (state.frameTime = ui.video.currentTime));
    ui.video.addEventListener("seeked", () => (state.frameTime = ui.video.currentTime));
    return;
  }
  const onFrame = (_now: number, metadata: VideoFrameCallbackMetadata) => {
    state.frameTime = metadata.mediaTime;
    ui.video.requestVideoFrameCallback(onFrame);
  };
  ui.video.requestVideoFrameCallback(onFrame);
}

function togglePlay(): void {
  if (!state.meta) return;
  if (ui.video.paused) void ui.video.play();
  else ui.video.pause();
}

function seek(t: number): void {
  ui.video.currentTime = THREE.MathUtils.clamp(t, 0, ui.video.duration || t);
  state.frameTime = ui.video.currentTime;
}

/** Jump the video to the previous / next solved camera pose. */
function stepPose(direction: -1 | 1): void {
  const track = state.track;
  if (!track) return;
  ui.video.pause();
  const t = currentVideoTime();
  const poses = track.poses;
  const target =
    direction > 0 ? poses.find((p) => p.t > t + 1e-3) : [...poses].reverse().find((p) => p.t < t - 1e-3);
  if (target) seek(target.t);
  if (state.mode === "free") setMode("follow");
}

/** Jump to a capture moment and follow it (sent by optional components). */
window.addEventListener("capture:goto", (event) => {
  const { t } = (event as CustomEvent<{ t: number }>).detail;
  ui.video.pause();
  seek(t);
  setMode("follow");
});

ui.video.addEventListener("play", () => ui.play.classList.add("playing"));
ui.video.addEventListener("pause", () => ui.play.classList.remove("playing"));
ui.play.addEventListener("click", togglePlay);
ui.prevPose.addEventListener("click", () => stepPose(-1));
ui.nextPose.addEventListener("click", () => stepPose(1));
ui.scrub.addEventListener("input", () => {
  seek(Number(ui.scrub.value));
  showProgress();
});

window.addEventListener("keydown", (event) => {
  const target = event.target as HTMLElement;
  if (["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName) && target.getAttribute("type") !== "range") return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;

  if (event.code === "Space") {
    event.preventDefault();
    togglePlay();
  } else if (event.code === "KeyF") {
    setMode(state.mode === "follow" ? "free" : "follow");
  } else if (event.code === "Comma") {
    stepPose(-1);
  } else if (event.code === "Period") {
    stepPose(1);
  } else if (event.code === "Escape") {
    closePicker();
  }
});

// ── Per-frame update ───────────────────────────────────────────────────

let hudClock = 0;

viewer.onFrame((deltaTime) => {
  const camera = viewer.camera;
  const track = state.track;
  state.capture = track ? track.sample(currentVideoTime()) : null;

  if (state.mode === "follow" && state.capture) {
    camera.position.copy(state.capture.position);
    camera.quaternion.copy(state.capture.quaternion);
    layoutGuide(state.capture);
    drawWipe();
  } else {
    director.update(deltaTime);
    controls.update(deltaTime);
    if (Math.abs(camera.fov - FREE_FOV) > 0.01) {
      camera.fov += (FREE_FOV - camera.fov) * (1 - Math.exp(-FOV_RESPONSE * deltaTime));
      camera.updateProjectionMatrix();
    }
  }

  poi.update(deltaTime);
  minimap.draw(camera, state.capture);

  hudClock += deltaTime;
  if (hudClock > 0.05) {
    hudClock = 0;
    updateHud();
  }
});

function updateHud(): void {
  const t = currentVideoTime();
  ui.time.textContent = formatTime(t);
  if (document.activeElement !== ui.scrub) ui.scrub.value = String(t);
  showProgress();
}

/** Fill the scrubber track up to the current time. */
function showProgress(): void {
  const share = Number(ui.scrub.value) / (Number(ui.scrub.max) || 1);
  ui.scrub.style.setProperty("--progress", `${(share * 100).toFixed(2)}%`);
}

// ── Start ──────────────────────────────────────────────────────────────

// ── Optional components: comment a line out to remove that component ─────

// void import("./limitations").then(({ mountLimitations }) => mountLimitations(ui.viewport));

async function start(): Promise<void> {
  trackFrames();
  try {
    state.scenes = await loadIndex();
  } catch (error) {
    showError(`Could not load the scene list (${error instanceof Error ? error.message : error}).`);
    return;
  }
  window.addEventListener("hashchange", routeFromHash);
  routeFromHash();
}

// Handle for the browser checks in tests/browser (they read the camera and call `pick`).
(window as unknown as { gausswalk: object }).gausswalk = { viewer, controls, poi };

void start();
