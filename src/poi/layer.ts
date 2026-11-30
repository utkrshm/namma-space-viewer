// POI layer of the viewer: markers in the 3D view, search results for the F overlay, fly-to,
// adding a POI at a click (the + key) and the editing actions (rename, move, delete).
// The data logic is in model.ts and io.ts; the scene's POI file is read and written via persist.ts.
//
// Where POIs come from, in order:
//   1. the scene's pois.json (required): the pipeline's POIs and the places added with + (saved
//      there by server/pois-api.ts). With nav_bundle.json's grid, rooms and doorways it makes
//      the base the edits refer to (scene-pois.ts). The bundle's own `pois` are not used.
//   2. this browser's edits (localStorage): renames, moves, deletions, and POIs added where the
//      file cannot be written (a static host).

import * as THREE from "three";
import { createPoiMarkers, type PoiMarkers } from "../nav/kit/navkit-three.js";
import { createNavKit } from "../nav/kit/navkit.js";
import type { FlyControls } from "../controls";
import type { Viewer } from "../viewer";
import { CameraFlight } from "./fly.ts";
import { loadEdits, saveEdits } from "./io.ts";
import {
  addPoi,
  applyEdits,
  deletePoi,
  editCount,
  emptyEdits,
  floorPoint,
  isAdded,
  mergedKit,
  movePoi,
  renamePoi,
  resetPoi,
  searchDocument,
  stateOf,
} from "./model.ts";
import type { NavBundle, NavKit, Poi, PoiEdits } from "./model.ts";
import { searchPlaces } from "./search.ts";
import { PoiPanel, roomName, type PoiMode } from "./panel.ts";
import { PoiMenu } from "./menu.ts";
import { addToFile, readPoiFile, removeFromFile } from "./persist.ts";
import { parsePoiFile, sceneBundle } from "./scene-pois.ts";
import { MeshReveal } from "../meshview/reveal.ts";
import { LabelOcclusion, type OccludedLabel } from "./occlusion.ts";
import { RoomsLayer } from "../rooms/layer.ts";
import { renameRoom, viewerFromFloorOf, type BundleRoom } from "../rooms/model.ts";
import type { Boundary } from "../walkable";

const COLOUR = { backend: "#4cc3e6", manual: "#b388ff", selected: "#ff7a45" };
/** A press that moves more than this many pixels is a look-drag, not a click. */
const CLICK_SLOP_PX = 5;
/** Size of the picture taken of the splat around a new POI, CSS pixels. */
const SNAPSHOT_PX = 220;

export interface PoiHost {
  viewport: HTMLElement;
  viewer: Viewer;
  controls: FlyControls;
  /** Leave the capture path so the camera can be moved. */
  freeMode(): void;
  /** The left column, where the Rooms card goes. */
  column: HTMLElement;
  /** The right column under the plan, where the Mesh checkbox and the POI card go. */
  side: HTMLElement;
  /** Free fly should use this boundary (the scene's mesh), or its default when null. */
  setBoundary(boundary: Boundary | null): void;
}

/** One row of the search overlay. */
export interface PlaceRow {
  id: string;
  type: "poi" | "room";
  label: string;
  /** Room name for a POI; "Room" for a room. */
  caption: string;
  /** A real picture of the place (a crop of a capture frame or of the splat), or null. */
  thumbnailUrl: string | null;
  /** Words of the query that matched nothing. */
  unmatched: string[];
}

/** What happened to a POI added with the + key. */
export interface AddResult {
  poi: Poi;
  /** "file": written to the scene's pois.json; "browser": kept in this browser only. */
  savedTo: "file" | "browser";
  reason?: string;
}

/** Mesh hits this close to a label (m) never hide it. */
const OCCLUSION_TOLERANCE_M = 0.3;

export class PoiLayer {
  /** Called with the merged kit (pois.json plus this browser's edits) after every change. */
  onKitChange: (kit: NavKit) => void = () => {};
  /** Called when the + mode starts or ends, and when a POI was placed and needs a name. */
  onAddState: (state: "off" | "picking" | "naming", detail?: { label: string }) => void = () => {};

  private readonly panel: PoiPanel;
  private readonly flight: CameraFlight;
  private readonly rooms: RoomsLayer;
  private readonly menu: PoiMenu;
  private readonly reveal: MeshReveal;
  private menuAnchor: { id: string } | null = null;
  private scene = "";
  private assetBase = "";
  private viewerFromWorld: number[] | null = null;
  /** nav_bundle.json as built by the pipeline (grid, rooms, doorways; its `pois` are not used). */
  private navBundle: NavBundle | null = null;
  /** nav_bundle.json with the POIs of the scene's pois.json: the base the edits refer to. */
  private bundle: NavBundle | null = null;
  private base: NavKit | null = null;
  private kit: NavKit | null = null;
  private edits: PoiEdits = emptyEdits("");
  private markers: PoiMarkers | null = null;
  /** Hides the POI tags and doorway labels that a wall or furniture stands in front of. */
  private readonly occlusion = new LabelOcclusion();
  private selected: string | null = null;
  private naming = false;
  private mode: PoiMode = "browse";
  private movingId: string | null = null;
  private press: { x: number; y: number } | null = null;
  private visible = true;
  /** A POI placed with + that waits for its name: floor point and picture. */
  private pending: { floor: [number, number, number]; thumbnail: string | null } | null = null;
  private sceneToken = 0;

  constructor(private readonly host: PoiHost) {
    this.panel = new PoiPanel({
      onRestoreDeleted: () => this.change({ ...this.edits, deleted: [] }),
      onResetAll: () => this.change(emptyEdits(this.scene)),
      onRename: (id, label) => this.rename(id, label),
      onCancelNaming: (id) => this.cancelNaming(id),
      onMove: (id) => this.startMove(id),
      onDelete: (id) => void this.remove(id),
      onResetPoi: (id) => this.change(resetPoi(this.edits, id)),
      onClose: () => this.select(null, false),
      onToggleMesh: (on) => void this.toggleMesh(on),
    });
    this.menu = new PoiMenu({
      onRename: (id, label) => this.menuRename(id, label),
      onRemove: (id) => void this.remove(id),
      onClose: () => {
        this.menuAnchor = null;
        this.markers?.setSelected(this.selected);
      },
    });
    this.reveal = new MeshReveal(host.viewer);
    this.rooms = new RoomsLayer({
      scene: host.viewer.scene,
      camera: host.viewer.camera,
      column: host.column,
      names: () => this.edits.rooms ?? {},
      rename: (id, name) => this.change({ ...this.edits, rooms: renameRoom(this.edits.rooms ?? {}, id, name) }),
      flyTo: (id) => this.flyTo(id),
      setBoundary: (boundary) => host.setBoundary(boundary),
    });
    host.side.append(this.panel.root);
    this.flight = new CameraFlight(host.viewer.camera, () => {
      host.controls.enabled = true;
      host.controls.syncFromCamera();
    });

    const canvas = host.viewer.canvas;
    canvas.addEventListener("pointerdown", (event) => (this.press = { x: event.clientX, y: event.clientY }));
    canvas.addEventListener("pointerup", (event) => void this.onCanvasClick(event));
    window.addEventListener("keydown", (event) => {
      if (event.code === "Escape" && this.mode !== "browse") this.cancelPlacing();
    });
    // A press in an edit mode places a POI; it must not turn the camera.
    host.controls.blockDrag = () => this.mode !== "browse";
    document.addEventListener("pointerdown", (event) => {
      if (this.menu.isOpen && !this.menu.root.contains(event.target as Node)) this.menu.close(false);
    });
  }

  /** Number of POI labels in the 3D view (for the browser checks). */
  get markerCount(): number {
    return this.markers?.sprites.length ?? 0;
  }

  /** The reveal controller, for the browser checks. */
  get meshReveal(): MeshReveal {
    return this.reveal;
  }

  /** True while the camera is moving to a POI. */
  get flying(): boolean {
    return this.flight.active;
  }

  /** The scene's kit without the browser's edits (rooms and grid), or null. */
  get baseKit(): NavKit | null {
    return this.base;
  }

  get placesVisible(): boolean {
    return this.visible;
  }

  get adding(): boolean {
    return this.mode === "add" || this.pending !== null;
  }

  // ── Scene ───────────────────────────────────────────────────────────

  /** Show the POIs of a scene. `bundle` is its nav_bundle.json (null when the scene has none). */
  async setScene(
    sceneId: string,
    assetBase: string,
    viewerFromWorld: number[],
    bundle: NavBundle | null,
    extra: { meshUrl?: string; bounds: { min: number[]; max: number[] } } | null = null,
  ): Promise<void> {
    this.clear();
    const token = ++this.sceneToken;
    if (!bundle) return;

    this.scene = sceneId;
    this.assetBase = assetBase;
    this.viewerFromWorld = viewerFromWorld;
    this.navBundle = bundle;
    await this.loadBase();
    if (token !== this.sceneToken || !this.base) return;

    this.edits = loadEdits(this.storage(), sceneId);
    this.rooms.setScene(this.bundle!, this.base, assetBase);
    const meshUrl = extra?.meshUrl ?? (bundle as { mesh?: { url: string } }).mesh?.url ?? null;
    this.reveal.setScene(
      meshUrl && extra
        ? { meshUrl: assetBase + meshUrl, viewerFromFloor: viewerFromFloorOf(this.base), bounds: extra.bounds }
        : null,
    );
    this.panel.setMeshAvailable(this.reveal.available);
    this.rebuild();
    this.panel.show(true);
    if (editCount(this.edits)) this.panel.say(`Restored ${editCount(this.edits)} saved edit(s) from this browser.`);
  }

  /** Load the scene's POIs from its pois.json, on the bundle's grid, rooms and doorways. */
  private async loadBase(): Promise<void> {
    const navBundle = this.navBundle!;
    let merged: NavBundle;
    const text = await readPoiFile(this.assetBase);
    try {
      if (!text) throw new Error("the scene has no pois.json");
      merged = sceneBundle(navBundle, parsePoiFile(text));
    } catch (error) {
      // pois.json is required (docs/ASSETS.md); an old build without it still opens, with the
      // bundle's POIs, and says so.
      console.warn(`${error instanceof Error ? error.message : error}; showing the POIs of nav_bundle.json`);
      this.panel.say("This scene has no readable pois.json; showing the navigation bundle's POIs.", true);
      merged = applyEdits(navBundle, emptyEdits(""));
    }
    this.bundle = merged;
    this.base = createNavKit(merged, this.kitOptions());
  }

  clear(): void {
    this.sceneToken++;
    this.setMode("browse");
    this.pending = null;
    this.menu.close(false);
    this.reveal.clear();
    this.panel.setMeshAvailable(false);
    this.disposeMarkers();
    this.navBundle = this.bundle = this.base = this.kit = null;
    this.selected = null;
    this.flight.cancel();
    this.rooms.clear();
    this.panel.show(false);
    this.panel.hideCard();
  }

  /** Once per frame, `deltaTime` in seconds. */
  update(deltaTime: number): void {
    this.markers?.update(this.host.viewer.camera);
    this.rooms.update();
    this.occlusion.apply(this.kit, this.host.viewer.camera, this.occludedLabels());
    this.reveal.update(deltaTime);
    this.followMenu();
    if (this.flight.active) this.flight.update(deltaTime);
  }

  /**
   * The scene mesh (viewer-space triangles, nine numbers each) that hides the labels behind walls
   * and furniture; null shows every label.
   */
  setOccluder(triangles: Float32Array | null): void {
    this.occlusion.setTriangles(triangles);
  }

  /** The labels the occlusion test applies to: POI tags (around their object) and doorway pills. */
  private occludedLabels(): OccludedLabel[] {
    const labels: OccludedLabel[] = [];
    const kit = this.kit;
    if (this.markers && kit) {
      const byId = new Map(kit.pois.map((poi) => [poi.id, poi]));
      for (const sprite of this.markers.sprites) {
        const size = (byId.get(sprite.userData.poiId as string) as { box?: { size_m?: number[] } } | undefined)?.box?.size_m;
        // The tag sits at the object's centre: its own surfaces lie up to about half its width away.
        const half = size ? Math.max(size[0] ?? 0, size[1] ?? 0) / 2 : 0;
        labels.push({ sprite, toleranceM: OCCLUSION_TOLERANCE_M + Math.min(half, 0.8), resetEachFrame: true });
      }
    }
    if (this.visible) for (const sprite of this.rooms.labelSprites) labels.push({ sprite, toleranceM: OCCLUSION_TOLERANCE_M, resetEachFrame: false });
    return labels;
  }

  /** Stop a fly-to in progress (the user took the camera). */
  cancelFlight(): void {
    if (!this.flight.active) return;
    this.flight.cancel();
    this.host.controls.enabled = true;
    this.host.controls.syncFromCamera();
  }

  // ── Show / hide (P) ─────────────────────────────────────────────────

  /** Show or hide the POI labels, the room outline and the doorway labels. */
  setPlacesVisible(visible: boolean): void {
    this.visible = visible;
    this.markers?.setVisibleIds(visible ? null : []);
    this.rooms.setVisible(visible);
    if (!visible) this.menu.close(false);
  }

  // ── Search (F overlay) ──────────────────────────────────────────────

  /** Places matching `query`, best first; every place when the query is empty. */
  searchRows(query: string, limit = 40): PlaceRow[] {
    const kit = this.kit;
    if (!kit) return [];
    const rooms = kit.rooms as BundleRoom[];
    const rowOfPoi = (poi: Poi, unmatched: string[] = []): PlaceRow => ({
      id: poi.id,
      type: "poi",
      label: poi.label,
      caption: roomName(kit.rooms, poi) ?? "No room",
      thumbnailUrl: kit.thumbnailUrl(poi),
      unmatched,
    });
    const rowOfRoom = (room: BundleRoom, unmatched: string[] = []): PlaceRow => {
      const picture = room.room_images?.[0]?.thumbnail;
      const count = kit.pois.filter((p) => p.room === room.id).length;
      return { id: room.id, type: "room", label: room.label, caption: `${count} place${count === 1 ? "" : "s"}`, thumbnailUrl: picture ? this.assetBase + picture : null, unmatched };
    };

    if (!query.trim()) {
      const pois = [...kit.pois].sort((a, b) => (roomName(kit.rooms, a) ?? "~").localeCompare(roomName(kit.rooms, b) ?? "~") || a.label.localeCompare(b.label));
      return [...rooms.map((r) => rowOfRoom(r)), ...pois.map((p) => rowOfPoi(p))].slice(0, limit);
    }
    const rows: PlaceRow[] = [];
    for (const hit of searchPlaces(kit, query, limit)) {
      const poi = hit.type === "poi" ? kit.pois.find((p) => p.id === hit.id) : null;
      const room = hit.type === "room" ? rooms.find((r) => r.id === hit.id) : null;
      if (poi) rows.push(rowOfPoi(poi, hit.unmatched));
      else if (room) rows.push(rowOfRoom(room, hit.unmatched));
    }
    return rows;
  }

  /** Go to a place chosen in the search: fly there and show its card (or select the room). */
  choose(id: string): void {
    if (this.kit?.rooms.some((r) => r.id === id)) this.rooms.select(id, true);
    else this.select(id, true);
  }

  // ── Click menu and mesh toggle ──────────────────────────────────────

  private openMenu(id: string): void {
    const poi = this.poiById(id);
    if (!poi) return;
    this.menuAnchor = { id };
    this.markers?.setSelected(id);
    const at = this.markerScreen(id);
    this.menu.open(id, poi.label, at?.x ?? 16, at?.y ?? 16);
  }

  /** Page position of a marker, or null when it is behind the camera or off screen. */
  markerScreen(id: string): { x: number; y: number } | null {
    const sprite = this.markers?.sprites.find((s) => s.userData.poiId === id);
    if (!sprite) return null;
    const { camera, canvas } = this.host.viewer;
    const p = sprite.position.clone().project(camera);
    if (p.z > 1 || Math.abs(p.x) > 1 || Math.abs(p.y) > 1) return null;
    const rect = canvas.getBoundingClientRect();
    return { x: rect.left + ((p.x + 1) / 2) * rect.width, y: rect.top + ((1 - p.y) / 2) * rect.height };
  }

  private followMenu(): void {
    const anchor = this.menuAnchor;
    if (!anchor || !this.menu.isOpen) return;
    const at = this.markerScreen(anchor.id);
    this.menu.moveTo(at?.x ?? null, at?.y ?? null);
  }

  private menuRename(id: string, label: string): void {
    this.change(renamePoi(this.edits, id, label));
    this.panel.say(`Renamed to "${label}".`);
  }

  private async toggleMesh(on: boolean): Promise<void> {
    try {
      await this.reveal.setOn(on);
    } catch (error) {
      console.warn("mesh unavailable", error);
      this.panel.setMeshAvailable(false);
      this.panel.say("Could not load the mesh of this scene.", true);
    }
  }

  // ── State changes ───────────────────────────────────────────────────

  private kitOptions() {
    return { viewerFromWorld: this.viewerFromWorld, baseUrl: this.assetBase };
  }

  private storage(): Storage {
    // Some browsers throw on access when storage is blocked; an empty stand-in keeps the viewer usable.
    try {
      return window.localStorage;
    } catch {
      return { getItem: () => null, setItem: () => {}, removeItem: () => {} } as unknown as Storage;
    }
  }

  /** Make `edits` current: save them and redraw. */
  private change(edits: PoiEdits): void {
    this.edits = edits;
    try {
      saveEdits(this.storage(), edits);
    } catch {
      this.panel.say("Could not save in this browser; export to keep your edits.");
    }
    this.rebuild();
  }

  /** Rebuild the merged kit, markers, panel counts and card from the current edits. */
  private rebuild(): void {
    if (!this.bundle) return;
    this.kit = mergedKit(this.bundle, this.edits, this.kitOptions());
    this.disposeMarkers();

    const { viewer } = this.host;
    this.markers = createPoiMarkers(THREE, this.kit, {
      pois: this.kit.pois,
      camera: viewer.camera,
      domElement: viewer.canvas,
      onClick: (poi) => this.mode === "browse" && this.visible && this.openMenu(poi.id),
      anchor: "centre",
      makeLabelTexture: (text, selected, poi) => labelTexture(text, selected, poi),
    });
    viewer.scene.add(this.markers.object);
    this.markers.setSelected(this.selected);
    if (!this.visible) this.markers.setVisibleIds([]);

    this.rooms.refresh(this.kit);
    this.onKitChange(this.kit);
    this.panel.setCounts(editCount(this.edits) - this.edits.deleted.length, this.edits.deleted.length);
    if (this.selected && !this.kit.get(this.selected)) this.selected = null;
    this.showCard();
  }

  private disposeMarkers(): void {
    if (!this.markers) return;
    this.host.viewer.scene.remove(this.markers.object);
    this.markers.dispose();
    this.markers = null;
  }

  // ── Selection ───────────────────────────────────────────────────────

  private poiById(id: string): Poi | null {
    return this.kit?.pois.find((poi) => poi.id === id) ?? null;
  }

  private select(id: string | null, fly: boolean): void {
    this.selected = id;
    this.naming = false;
    this.markers?.setSelected(id);
    this.showCard();
    if (id && fly) this.flyTo(id);
  }

  private showCard(): void {
    const poi = this.selected ? this.poiById(this.selected) : null;
    if (!poi || !this.kit) {
      this.panel.hideCard();
      return;
    }
    this.panel.showCard({
      poi,
      state: this.inFile(poi) ? "file" : stateOf(this.edits, poi.id),
      roomLabel: roomName(this.kit.rooms, poi),
      thumbnailUrl: this.kit.thumbnailUrl(poi),
      naming: this.naming,
    });
  }

  private flyTo(id: string): void {
    const kit = this.kit;
    const target = kit?.flyTo(id);
    if (!target || !kit) return;
    // A room has no object to look at: keep the heading when its standing point is at its centre.
    if (kit.rooms.some((r) => r.id === id)) {
      const near = Math.hypot(target.lookAt[0] - target.position[0], target.lookAt[2] - target.position[2]) < 0.4 * kit.viewerUnitsPerMetre;
      if (near) Object.assign(target, { yaw: this.host.controls.heading, pitch: 0 });
    }

    this.host.freeMode();
    this.host.controls.enabled = false;
    this.flight.start({ position: target.position, yaw: target.yaw, pitch: target.pitch });
  }

  // ── Adding (+) and editing ──────────────────────────────────────────

  private setMode(mode: PoiMode, movingId: string | null = null): void {
    this.mode = mode;
    this.movingId = movingId;
    const moving = movingId ? this.poiById(movingId)?.label : undefined;
    this.panel.setMode(mode, moving);
    if (mode === "browse") this.panel.say("");
    this.host.viewer.canvas.style.cursor = mode === "browse" ? "" : "crosshair";
  }

  /** The + key: the next click on the scene places a new POI. */
  startAdd(): void {
    if (!this.base) return;
    this.pending = null;
    this.menu.close(false);
    this.setMode("add");
    this.onAddState("picking");
  }

  /** Leave the + mode (or a move) without adding anything. */
  cancelPlacing(): void {
    const wasAdding = this.adding;
    this.pending = null;
    this.setMode("browse");
    if (wasAdding) this.onAddState("off");
  }

  /**
   * Name the POI placed with +, and save it: to the scene's pois.json when the server can write
   * it, else to this browser's edits.
   */
  async finishAdd(label: string): Promise<AddResult | null> {
    const pending = this.pending;
    const base = this.base;
    const name = label.trim();
    if (!pending || !base || !name) return null;
    this.pending = null;

    const scene = this.scene;
    const { poi } = addPoi(this.edits, base, name, pending.floor);
    const doc = searchDocument(poi, base.rooms);
    const result = await addToFile(scene, poi, doc, pending.thumbnail);
    if (scene !== this.scene) return null;

    if (result.saved && result.poi) {
      await this.loadBase();
      if (scene !== this.scene || !this.base) return null;
      this.rooms.setScene(this.bundle!, this.base, this.assetBase);
      this.rebuild();
      this.select(result.poi.id, false);
      return { poi: result.poi, savedTo: "file" };
    }

    const local = addPoi(this.edits, base, name, pending.floor);
    this.change(local.edits);
    this.select(local.poi.id, false);
    return { poi: local.poi, savedTo: "browser", reason: result.reason };
  }

  private startMove(id: string): void {
    this.setMode("move", id);
  }

  private async onCanvasClick(event: PointerEvent): Promise<void> {
    const press = this.press;
    this.press = null;
    if (!press || this.mode === "browse" || !this.base) return;
    if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > CLICK_SLOP_PX) return;

    // The splat point under the cursor, viewer space; converted to the floor frame for the model.
    const hit = this.host.viewer.pick(event.clientX, event.clientY);
    if (!hit) {
      if (this.mode === "add") this.onAddState("picking", { label: "No surface there. Click on part of the scene." });
      else this.panel.say("No surface under the cursor. Click on part of the scene.", true);
      return;
    }
    const floor = floorPoint(this.base, [hit.x, hit.y, hit.z]);

    if (this.mode === "add") {
      this.pending = { floor: [floor[0], floor[1], floor[2]], thumbnail: this.snapshot(event.clientX, event.clientY) };
      this.setMode("browse");
      this.onAddState("naming", { label: "" });
    } else if (this.movingId) {
      const id = this.movingId;
      this.setMode("browse");
      this.change(movePoi(this.edits, this.base, id, floor));
      this.select(id, false);
    }
  }

  /** A JPEG of the splat render around a screen point, without labels; null if it fails. */
  private snapshot(clientX: number, clientY: number): string | null {
    try {
      const markers = this.markers?.object;
      const wasVisible = markers?.visible ?? false;
      if (markers) markers.visible = false;
      this.rooms.setVisible(false);
      const image = this.host.viewer.snapshot(clientX, clientY, SNAPSHOT_PX);
      if (markers) markers.visible = wasVisible;
      this.rooms.setVisible(this.visible);
      return image;
    } catch (error) {
      console.warn("could not take the POI picture", error);
      return null;
    }
  }

  private rename(id: string, label: string): void {
    this.naming = false;
    this.change(renamePoi(this.edits, id, label));
    this.select(id, false);
  }

  private cancelNaming(id: string): void {
    this.naming = false;
    this.selected = null;
    this.change(deletePoi(this.edits, id));
  }

  /** True for a POI that was added in the viewer and saved to the scene's pois.json. */
  private inFile(poi: Poi): boolean {
    return poi.kind === "manual" && poi.id.startsWith("manual-") && !isAdded(this.edits, poi.id) && !!this.base?.get(poi.id);
  }

  private async remove(id: string): Promise<void> {
    const poi = this.poiById(id);
    this.selected = null;
    // A POI added to the scene's file is removed from the file.
    if (poi && this.inFile(poi) && (await removeFromFile(this.scene, id))) {
      await this.loadBase();
      if (this.base) this.rooms.setScene(this.bundle!, this.base, this.assetBase);
      this.rebuild();
      this.panel.say(`Removed "${poi?.label ?? id}" from the scene's POI file.`);
      return;
    }
    this.change(deletePoi(this.edits, id));
    this.panel.say(`Deleted "${poi?.label ?? id}"${isAdded(this.edits, id) ? "" : ". Use Restore deleted to undo."}`);
  }

}

/** Pill with the POI name, drawn on a canvas (same look as the kit's default). */
function labelTexture(text: string, selected: boolean, poi: Poi): { texture: THREE.Texture; aspect: number } {
  const dpr = 2;
  const font = 13 * dpr;
  const pad = 6 * dpr;
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d")!;
  context.font = `600 ${font}px system-ui, sans-serif`;
  const width = Math.ceil(context.measureText(text).width) + 2 * pad + 16 * dpr;
  const height = font + 2 * pad;
  canvas.width = width;
  canvas.height = height;

  context.font = `600 ${font}px system-ui, sans-serif`;
  context.fillStyle = selected ? "rgba(255,122,69,0.95)" : "rgba(14,18,22,0.78)";
  context.beginPath();
  context.roundRect(0, 0, width, height, height / 2);
  context.fill();
  context.fillStyle = poi.kind === "manual" ? COLOUR.manual : COLOUR.backend;
  context.beginPath();
  context.arc(pad + 5 * dpr, height / 2, 5 * dpr, 0, 2 * Math.PI);
  context.fill();
  context.fillStyle = "#ffffff";
  context.textBaseline = "middle";
  context.fillText(text, pad + 16 * dpr, height / 2 + dpr);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return { texture, aspect: width / height };
}
