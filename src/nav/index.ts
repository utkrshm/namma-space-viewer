// Points of interest, search, routes and walking for one scene. Wires the navigation kit
// (src/nav/kit/, from spacegen's viewer_kit) to the viewer: markers, the info card, search,
// fly-to, the route and guided walk, walk mode, the plan overlay and manual names.
//
// Frames: the kit works on the floor frame (metres) and converts to viewer space (y up,
// floor at y = 0, camera heights) with the scene's own `viewer_from_world`, see docs/ASSETS.md.

import "./nav.css";
import * as THREE from "three";
import { sceneUrl, type SceneMeta } from "../assets";
import type { FlyControls } from "../controls";
import type { Minimap } from "../minimap";
import type { Viewer } from "../viewer";
import { InfoCard, type Target } from "./card";
import { CameraDirector, type Pose } from "./director";
import { el } from "./dom";
import { applyEdits, addedId, emptyEdits, loadEdits, parseEdits, saveEdits, serialiseEdits, type ManualEdits } from "./edits";
import { FloorWalker } from "./floor-walker";
import { loadBundle, type NavKit, type NavKitOptions, type NavRouteFound, type Poi, type Room, type SceneSearchHit, type Vec2, type Vec3, type ViewerWalk } from "./kit/navkit.js";
import { PoiMarkers } from "./markers";
import { NavMinimapLayer } from "./minimap-layer";
import { RoomHighlight } from "./room-highlight";
import { RoutePanel } from "./route-panel";
import { RouteView } from "./route-view";
import { SearchBox } from "./search";

const CLICK_SLOP_PX = 5;
const MAX_PICK_DISTANCE_M = 25; // floor clicks further than this are ignored
const SLOW_TICK_S = 0.25; // distance readout, camera room
const FAR_START_M = 0.4; // further than this from a route's start, the camera flies there first
const SNAP_MESSAGE_M = 0.75; // a route start moved further than this is mentioned to the user

export interface NavHost {
  viewer: Viewer;
  controls: FlyControls;
  minimap: Minimap;
  /** The 3D view; overlays are added to it. */
  viewport: HTMLElement;
  /** The row of mode buttons inside the view; the walk and edit toggles are added to it. */
  dock: HTMLElement;
  /** Leave "follow capture" for free fly before the camera is moved. */
  leaveFollow(): void;
}

interface ActiveRoute {
  route: NavRouteFound;
  target: Target;
  title: string;
  /** Faces the place at the end of a walk; null for rooms and floor points. */
  face: Poi | null;
}

export class NavSystem {
  private kit: NavKit | null = null;
  private baseKit: NavKit | null = null;
  private kitOptions: NavKitOptions = {};
  private sceneId = "";
  private edits: ManualEdits = emptyEdits();
  private editing = false;
  private walkMode = false;

  private readonly director: CameraDirector;
  private readonly markers: PoiMarkers;
  private readonly card: InfoCard;
  private readonly search: SearchBox;
  private readonly routePanel: RoutePanel;
  private readonly roomChip = el("div", { class: "room-chip" });
  private readonly editBar: HTMLElement;
  private readonly toast = el("div", { class: "nav-toast", attrs: { role: "status" } });
  private readonly crosshair = el("div", { class: "crosshair" });
  private readonly toggles: HTMLElement;
  private readonly walkToggle: HTMLButtonElement;
  private readonly editToggle: HTMLButtonElement;
  private readonly importInput = el("input", { attrs: { type: "file", accept: "application/json,.json", hidden: "" } });

  private routeView: RouteView | null = null;
  private roomHighlight: RoomHighlight | null = null;
  private minimapLayer: NavMinimapLayer | null = null;
  private walker: FloorWalker | null = null;
  private active: ActiveRoute | null = null;
  private toastTimer = 0;
  private slowClock = 0;
  private clock = 0;
  private down: { x: number; y: number; locked: boolean } | null = null;
  private readonly raycaster = new THREE.Raycaster();

  constructor(private readonly host: NavHost) {
    const { viewport, viewer } = host;
    this.director = new CameraDirector(viewer.camera, host.controls);
    this.director.onIdle = () => this.routePanel.setWalking(false, false);

    const layer = el("div", { class: "nav-layer" });
    this.markers = new PoiMarkers(layer, viewer.canvas, { onSelect: (poi) => this.selectPoi(poi) });
    this.card = new InfoCard({
      onGo: (target) => this.planRoute(target),
      onClose: () => this.clearSelection(),
      onSelectPoi: (poi) => this.selectPoi(poi),
      onRenamePoi: (poi, label) => this.renamePoi(poi, label),
      onRenameRoom: (room, label) => this.renameRoom(room, label),
      onDeletePoi: (poi) => this.deletePoi(poi),
      onAddPoi: (xy, label) => this.addPoi(xy, label),
    });
    this.search = new SearchBox({
      onChoose: (hit) => this.flyToHit(hit),
      onResults: (hits) => this.markers.setFocus(hits ? hits.map((hit) => hit.id) : null),
      distanceTo: (item) => this.distanceTo(item),
    });
    this.routePanel = new RoutePanel({
      onStart: () => this.startWalk(),
      onPause: () => this.togglePause(),
      onCancel: () => this.cancelRoute(),
    });

    this.editBar = el("div", { class: "edit-bar" },
      el("span", { text: "Edit names: click a place or the floor" }),
      el("button", { class: "card-link", attrs: { type: "button" }, text: "Export", on: { click: () => this.exportEdits() } }),
      el("button", { class: "card-link", attrs: { type: "button" }, text: "Import", on: { click: () => this.importInput.click() } }),
      el("button", { class: "card-link danger", attrs: { type: "button" }, text: "Reset", on: { click: () => this.resetEdits() } }),
    );
    this.editBar.hidden = true;
    this.importInput.addEventListener("change", () => void this.importEdits());

    this.walkToggle = this.toggleButton("Walk mode", "G", () => this.setWalkMode(!this.walkMode));
    this.editToggle = this.toggleButton("Edit names", null, () => this.setEditing(!this.editing));
    this.toggles = el("div", { class: "segmented nav-toggles" }, this.walkToggle, this.editToggle);
    this.toggles.hidden = true;

    const column = el("div", { class: "nav-column" }, this.search.root, this.roomChip, this.editBar, this.routePanel.root);
    viewport.append(layer, column, this.card.root, this.toast, this.crosshair, this.importInput);
    host.dock.append(this.toggles);

    viewer.canvas.addEventListener("pointerdown", this.onPointerDown, true);
    viewer.canvas.addEventListener("pointerup", this.onPointerUp);
    window.addEventListener("keydown", this.onKeyDown);
  }

  // ── Scene lifecycle ──────────────────────────────────────────────────

  /** Drop everything of the previous scene. */
  clear(): void {
    this.director.cancel(false);
    this.setWalkMode(false, true);
    this.setEditing(false);
    this.routeView?.dispose();
    this.roomHighlight?.dispose();
    this.routeView = this.roomHighlight = this.minimapLayer = this.walker = null;
    this.active = null;
    this.kit = this.baseKit = null;
    this.card.hide();
    this.routePanel.hide();
    this.markers.setKit(null);
    this.search.setKit(null);
    this.host.minimap.layer = null;
    this.toggles.hidden = true;
    this.roomChip.textContent = "";
  }

  /**
   * Load the scene's navigation bundle. A scene without one simply has no navigation UI.
   * `isCurrent` says whether the scene is still the one on screen when the download ends.
   */
  async load(meta: SceneMeta, isCurrent: () => boolean): Promise<void> {
    if (!meta.nav) return;
    const options: NavKitOptions = { viewerFromWorld: meta.viewer_from_world, baseUrl: sceneUrl(meta.id, "") };
    const kit = await loadBundle(sceneUrl(meta.id, meta.nav.url), options);
    if (!isCurrent()) return; // another scene was picked while this one downloaded
    this.kitOptions = options;
    this.sceneId = meta.id;
    this.baseKit = kit;
    this.edits = loadEdits(meta.id);
    this.walker = new FloorWalker(kit);
    this.routeView = new RouteView(kit, this.host.viewer.scene);
    this.roomHighlight = new RoomHighlight(this.host.viewer.scene);
    this.mount();
    this.toggles.hidden = false;
  }

  /** (Re)build everything that shows the kit's POIs and rooms; used after loading and after edits. */
  private mount(): void {
    if (!this.baseKit) return;
    const { kit, unmatched } = applyEdits(this.baseKit, this.edits, this.kitOptions);
    if (unmatched.length) console.warn("manual edits that match nothing in this scene:", unmatched);
    this.kit = kit;
    this.walker = new FloorWalker(kit);

    this.markers.setKit(kit);
    this.search.setKit(kit);
    this.search.refresh();
    this.minimapLayer = new NavMinimapLayer(kit, (poi) => this.selectPoi(poi));
    this.minimapLayer.route = this.active?.route ?? null;
    this.minimapLayer.selectedId = this.card.current?.type === "poi" ? this.card.current.poi.id : null;
    this.host.minimap.layer = this.minimapLayer;
  }

  // ── Per frame ────────────────────────────────────────────────────────

  /** Once per frame, in free fly, before the controls update. */
  drive(deltaTime: number): void {
    this.director.update(deltaTime);
  }

  /** Once per frame, after the camera has its final position. */
  update(deltaTime: number): void {
    const kit = this.kit;
    if (!kit) return;
    this.clock += deltaTime;
    this.routeView?.update(this.clock);
    this.markers.update(this.host.viewer.camera);
    this.crosshair.classList.toggle("on", document.pointerLockElement === this.host.viewer.canvas);

    this.slowClock += deltaTime;
    if (this.slowClock < SLOW_TICK_S) return;
    this.slowClock = 0;
    const room = kit.roomAt(this.cameraFloor());
    this.markers.setCameraRoom(room ? room.id : null);
    this.roomChip.textContent = room ? `You are in: ${room.label}` : "";
    this.roomChip.hidden = !room;
    const current = this.card.current;
    if (current) this.card.setDistance(this.distanceToTarget(current));
  }

  /** Stop any camera move (called on keyboard or mouse input, or when following the capture). */
  interrupt(): void {
    if (this.director.busy) this.director.cancel();
  }

  // ── Selecting ────────────────────────────────────────────────────────

  private selectPoi(poi: Poi): void {
    this.showTarget({ type: "poi", poi });
  }

  private showTarget(target: Target): void {
    const kit = this.kit;
    if (!kit) return;
    const poiId = target.type === "poi" ? target.poi.id : null;
    this.markers.setSelected(poiId);
    if (this.minimapLayer) this.minimapLayer.selectedId = poiId;
    this.roomHighlight?.show(kit, target.type === "room" ? target.room : null);
    this.card.show(kit, target, this.editing);
    this.card.setDistance(this.distanceToTarget(target));
  }

  private clearSelection(): void {
    this.card.hide();
    this.markers.setSelected(null);
    this.roomHighlight?.show(this.kit!, null);
    if (this.minimapLayer) this.minimapLayer.selectedId = null;
  }

  private cameraFloor(): Vec2 {
    return this.kit!.floorFromViewerPoint(this.host.viewer.camera.position.toArray());
  }

  private distanceToTarget(target: Target): number | null {
    if (target.type === "poi") return this.distanceTo(target.poi);
    if (target.type === "room") return target.xy ? this.distanceToXy(target.xy) : this.distanceTo(target.room);
    return this.distanceToXy(target.xy);
  }

  private distanceTo(item: Poi | Room): number | null {
    if (!this.kit) return null;
    return this.distanceToXy([item.centre_m[0], item.centre_m[1]]);
  }

  private distanceToXy(xy: Vec2): number {
    const here = this.cameraFloor();
    return Math.hypot(xy[0] - here[0], xy[1] - here[1]);
  }

  // ── Clicks on the 3D view ────────────────────────────────────────────

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || event.pointerType === "touch") {
      this.down = event.button === 0 ? { x: event.clientX, y: event.clientY, locked: false } : null;
      return;
    }
    this.down = { x: event.clientX, y: event.clientY, locked: document.pointerLockElement === this.host.viewer.canvas };
  };

  /**
   * A click (press and release without moving) on the 3D view. Markers are page elements and
   * handle their own clicks; this picks what is on the floor under the pointer. While the
   * mouse is captured the pointer is hidden and the screen centre is the target.
   */
  private readonly onPointerUp = (event: PointerEvent): void => {
    const down = this.down;
    this.down = null;
    const kit = this.kit;
    if (!down || !kit || event.button !== 0) return;
    if (Math.hypot(event.clientX - down.x, event.clientY - down.y) > CLICK_SLOP_PX && !down.locked) return;

    if (down.locked) {
      const hovered = this.markers.hovered;
      if (hovered) {
        this.selectPoi(hovered);
        return;
      }
    }
    const canvas = this.host.viewer.canvas;
    const rect = canvas.getBoundingClientRect();
    const x = down.locked ? 0 : ((down.x - rect.left) / rect.width) * 2 - 1;
    const y = down.locked ? 0 : -(((down.y - rect.top) / rect.height) * 2 - 1);
    this.pickFloor(x, y);
  };

  /** Select the POI or room at the floor point under normalised screen position (x, y). */
  private pickFloor(x: number, y: number): void {
    const kit = this.kit!;
    this.raycaster.setFromCamera(new THREE.Vector2(x, y), this.host.viewer.camera);
    const { origin, direction } = this.raycaster.ray;
    const xy = kit.floorFromRay(origin.toArray(), direction.toArray());
    if (!xy || this.distanceToXy(xy) > MAX_PICK_DISTANCE_M) return;

    const hit = kit.pick(xy, 0.3);
    if (hit?.type === "poi") this.selectPoi(hit.poi);
    else if (hit?.type === "room") this.showTarget({ type: "room", room: hit.room, xy });
    else if (kit.isWalkable(xy) || this.editing) this.showTarget({ type: "point", xy });
    else this.clearSelection();
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    const target = event.target as HTMLElement;
    if (target.isContentEditable || ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName)) return;
    if (event.ctrlKey || event.metaKey || event.altKey || !this.kit) return;

    if (event.code === "KeyG") this.setWalkMode(!this.walkMode);
    else if (event.code === "Escape" && this.card.current && !document.pointerLockElement) this.clearSelection();
  };

  // ── Search result: fly there ─────────────────────────────────────────

  private flyToHit(hit: SceneSearchHit): void {
    const kit = this.kit!;
    const item = hit.item;
    this.host.leaveFollow();
    if (hit.type === "poi") this.showTarget({ type: "poi", poi: item as Poi });
    else this.showTarget({ type: "room", room: item as Room });

    const pose = this.viewPose(item);
    if (!pose) return;

    // Follow the walkable route when there is one, so the camera goes through doorways
    // instead of straight through walls.
    const route = kit.route({ viewer: this.host.viewer.camera.position.toArray() as Vec3 }, item);
    const path = route.found ? kit.walk(route).path.map(([x, y]) => kit.floorToViewer([x, y, 0])) : [];
    this.director.flyTo(pose, path);
  }

  /**
   * Where to put the camera to look at a place: its standing point or recorded view. A place
   * with neither (nothing walkable next to it) is viewed from 1.8 m away on the camera's side.
   */
  private viewPose(item: Poi | Room): Pose | null {
    const kit = this.kit!;
    const hasSpot = item.standing_point !== null || ("view" in item && item.view !== null);
    if (hasSpot || !("box" in item)) {
      const view = kit.flyTo(item);
      return view && { position: view.position, yaw: view.yaw, pitch: THREE.MathUtils.clamp(view.pitch, -0.6, 0.6) };
    }
    const here = this.cameraFloor();
    const [cx, cy] = item.centre_m;
    const length = Math.hypot(here[0] - cx, here[1] - cy) || 1;
    const spot: Vec2 = [cx + ((here[0] - cx) / length) * 1.8, cy + ((here[1] - cy) / length) * 1.8];
    const [x, , z] = kit.floorToViewer([spot[0], spot[1], 0]);
    const position: Vec3 = [x, kit.eyeHeight(), z];
    const look = kit.floorToViewer(item.centre_m);
    const dx = look[0] - x;
    const dz = look[2] - z;
    const pitch = Math.atan2(look[1] - position[1], Math.hypot(dx, dz));
    return { position, yaw: Math.atan2(-dx, -dz), pitch: THREE.MathUtils.clamp(pitch, -0.6, 0.6) };
  }

  // ── Routes ───────────────────────────────────────────────────────────

  private targetTitle(target: Target): string {
    if (target.type === "poi") return target.poi.label;
    if (target.type === "room") return target.xy ? `a spot in ${target.room.label}` : target.room.label;
    return "this spot";
  }

  private planRoute(target: Target): void {
    const kit = this.kit!;
    this.director.cancel(false);
    const title = this.targetTitle(target);
    const camera = this.host.viewer.camera.position.toArray() as Vec3;

    const goal = target.type === "poi" ? target.poi : target.type === "room" && !target.xy ? target.room : target.xy!;
    let note: string | null = null;
    let route = kit.route({ viewer: camera }, goal);

    if (!route.found && route.code === "start_unwalkable") {
      // The camera is off the mapped floor (flying, or outside what the capture saw).
      const near = kit.nearestWalkable(this.cameraFloor(), 8);
      if (near) {
        route = kit.route(near.xy, goal);
        note = `You are ${near.distance_m.toFixed(1)} m off the mapped floor, so the route starts at the nearest floor spot.`;
      }
    } else if (!route.found && route.code === "goal_unwalkable" && Array.isArray(goal)) {
      const near = kit.nearestWalkable(goal, 1.5);
      if (near) route = kit.route({ viewer: camera }, near.xy);
    }

    if (!route.found) {
      this.setRoute(null);
      this.routePanel.showError(title, route.reason);
      return;
    }
    if (!note && route.from) {
      const here = this.cameraFloor();
      const moved = Math.hypot(route.polyline[0][0] - here[0], route.polyline[0][1] - here[1]);
      if (moved > SNAP_MESSAGE_M) note = `The route starts ${moved.toFixed(1)} m from you, at the nearest walkable floor.`;
    }

    this.setRoute({ route, target, title, face: target.type === "poi" ? target.poi : null });
    this.routePanel.showRoute(title, route, note);
  }

  private setRoute(active: ActiveRoute | null): void {
    this.active = active;
    const kit = this.kit!;
    if (active) this.routeView?.show(kit, active.route);
    else this.routeView?.clear();
    if (this.minimapLayer) this.minimapLayer.route = active?.route ?? null;
  }

  private cancelRoute(): void {
    this.director.cancel(false);
    this.setRoute(null);
    this.routePanel.hide();
  }

  /** Guided walk: fly to the start of the route if needed, then walk it at eye height. */
  private startWalk(): void {
    const kit = this.kit;
    const active = this.active;
    if (!kit || !active) return;
    this.host.leaveFollow();
    this.director.cancel(false);

    const walk = kit.walk(active.route, { startYaw: this.director.pose().yaw });
    const first = walk.at(0);
    const start: Pose = { position: first.position, yaw: first.yaw, pitch: 0 };
    this.routePanel.setWalking(true, false);

    const here = this.host.viewer.camera.position;
    const away = Math.hypot(here.x - start.position[0], here.z - start.position[2]) / kit.viewerUnitsPerMetre;
    if (away > FAR_START_M) this.director.flyTo(start, [], () => this.walkRoute(walk, active));
    else this.walkRoute(walk, active);
  }

  private walkRoute(walk: ViewerWalk, active: ActiveRoute): void {
    const scale = active.route.length_m / (walk.length_m || 1);
    this.director.startWalk(walk, this.arrivalPose(walk, active), {
      onProgress: (s) => {
        this.routeView?.setProgress(s * scale);
        this.routePanel.setProgress(s * scale);
      },
      onArrive: () => {
        this.routePanel.setWalking(false, false);
        this.routePanel.setProgress(active.route.length_m);
        this.showToast(`You have arrived at ${active.title}`);
      },
    });
  }

  /** The pose at the end of the walk, turned to look at the place. */
  private arrivalPose(walk: ViewerWalk, active: ActiveRoute): Pose | null {
    const kit = this.kit!;
    if (!active.face) return null;
    const end = walk.at(walk.duration_s);
    const centre = active.face.box.centre_m ?? active.face.centre_m;
    const look = kit.floorToViewer(centre);
    const dx = look[0] - end.position[0];
    const dy = look[1] - end.position[1];
    const dz = look[2] - end.position[2];
    return { position: end.position, yaw: Math.atan2(-dx, -dz), pitch: THREE.MathUtils.clamp(Math.atan2(dy, Math.hypot(dx, dz)), -0.5, 0.5) };
  }

  private togglePause(): void {
    this.director.togglePause();
    this.routePanel.setWalking(this.director.walking, this.director.paused);
  }

  // ── Walk mode ────────────────────────────────────────────────────────

  private setWalkMode(on: boolean, silent = false): void {
    const { controls, viewer } = this.host;
    if (on && (!this.walker || !this.kit)) return;
    if (on) {
      this.interrupt();
      if (!this.walker!.snap(viewer.camera.position)) {
        this.showToast("Walk mode needs a mapped floor nearby; you are too far from it.");
        return;
      }
      controls.walk = this.walker;
      controls.syncFromCamera();
      if (!silent) this.showToast("Walk mode: you stay on the floor and slide along furniture and walls.");
    } else {
      controls.walk = null;
    }
    this.walkMode = on;
    this.walkToggle.setAttribute("aria-checked", String(on));
  }

  // ── Manual names ─────────────────────────────────────────────────────

  private setEditing(on: boolean): void {
    this.editing = on;
    this.editToggle.setAttribute("aria-checked", String(on));
    this.editBar.hidden = !on;
    document.body.classList.toggle("editing-names", on);
    const current = this.card.current;
    if (current && this.kit) this.card.show(this.kit, current, on);
  }

  private commitEdits(reselect: string | null): void {
    saveEdits(this.sceneId, this.edits);
    this.mount();
    const poi = reselect ? (this.kit?.byId.get(reselect) as Poi | undefined) : undefined;
    if (poi) this.selectPoi(poi);
    else this.clearSelection();
  }

  private renamePoi(poi: Poi, label: string): void {
    const added = this.edits.add.find((edit) => addedId(edit) === poi.id);
    if (added) {
      added.label = label;
      this.commitEdits(addedId(added));
      return;
    }
    this.edits.rename = [...this.edits.rename.filter((edit) => edit.id !== poi.id), { id: poi.id, label }];
    this.commitEdits(poi.id);
  }

  private renameRoom(room: Room, label: string): void {
    this.edits.rooms = [...this.edits.rooms.filter((edit) => edit.id !== room.id), { id: room.id, label }];
    saveEdits(this.sceneId, this.edits);
    this.mount();
    const renamed = this.kit?.byId.get(room.id) as Room | undefined;
    const current = this.card.current;
    if (renamed) this.showTarget({ type: "room", room: renamed, xy: current?.type === "room" ? current.xy : undefined });
  }

  private deletePoi(poi: Poi): void {
    const added = this.edits.add.findIndex((edit) => addedId(edit) === poi.id);
    if (added >= 0) this.edits.add.splice(added, 1);
    else this.edits.delete = [...new Set([...this.edits.delete, poi.id])];
    this.commitEdits(null);
  }

  private addPoi(xy: Vec2, label: string): void {
    const edit = { label, xy: [Math.round(xy[0] * 100) / 100, Math.round(xy[1] * 100) / 100] as Vec2 };
    this.edits.add.push(edit);
    this.commitEdits(addedId(edit));
  }

  private resetEdits(): void {
    if (!window.confirm("Remove all your manual names for this scene?")) return;
    this.edits = emptyEdits();
    this.commitEdits(null);
    this.showToast("Manual names removed.");
  }

  /** Download the edits as `pois_manual.json` (the pipeline's manual layer). */
  private exportEdits(): void {
    const blob = new Blob([serialiseEdits(this.edits)], { type: "application/json" });
    const link = el("a", { attrs: { href: URL.createObjectURL(blob), download: `${this.sceneId}_pois_manual.json` } });
    link.click();
    URL.revokeObjectURL(link.href);
  }

  private async importEdits(): Promise<void> {
    const file = this.importInput.files?.[0];
    this.importInput.value = "";
    if (!file) return;
    try {
      this.edits = parseEdits(await file.text());
      this.commitEdits(null);
      this.showToast(`Imported ${this.edits.rename.length + this.edits.rooms.length} names and ${this.edits.add.length} new places.`);
    } catch (error) {
      this.showToast(`Could not import: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // ── Small UI pieces ──────────────────────────────────────────────────

  private toggleButton(label: string, key: string | null, onClick: () => void): HTMLButtonElement {
    return el("button", { attrs: { type: "button", role: "switch", "aria-checked": "false" }, on: { click: onClick } },
      el("span", { text: label }),
      key ? el("kbd", { text: key }) : null,
    );
  }

  private showToast(message: string): void {
    this.toast.textContent = message;
    this.toast.classList.add("on");
    window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => this.toast.classList.remove("on"), 4500);
  }
}
