// Navigation director: ties the planner, the guided walk, the 3D route, the plan overlay and
// the "Walk to" panel together for the scene on screen.
//
// Flow: a destination is chosen (list, plan click, or the `nav:go` event) -> a route is planned
// from where the camera stands and drawn in 3D and on the plan -> "Walk there" starts the guided
// walk -> the camera arrives, turns to the object, and `nav:arrived` is dispatched. Any camera
// input (keys, mouse look, wheel, plan click, mode change) stops the walk where it is.
//
// While a route is shown and the visitor moves on their own, it follows them: every
// REPLAN_INTERVAL_S of movement it is planned again from where the camera now stands, to the
// same stop (a POI's viewing spot is found once, when the route is first planned; that search is
// too slow to repeat). Reaching the stop on foot counts as arriving. `clear()` (Esc) drops the
// route and the destination.
//
// Two ways to go: every place that offers "Walk there" also offers directions ("Show
// directions" in the Walk to card, "Directions here" on the plan's menu, "Directions" in a
// label's menu, `nav:go` with mode "guide"). Directions plan and draw the route but leave the
// camera to the visitor: free fly and every control keep working, the route is planned again
// from where they stand as they move (as above), its arrows lead on from their feet, and a HUD
// over the view (directions-hud.ts) shows the way to turn, the distance and time left and the
// next instruction (guidance.ts). Arriving on foot ends directions with the arrival line and
// `nav:arrived`; Esc or the HUD's End drops them; the HUD's "Walk me there" walks the rest, and
// a walk started from directions goes back to directions when it is stopped.
//
// States: idle (no route) -> planned (route shown) -> walking | guiding; guiding -> walking
// (from guiding) -> guiding on stop; walking or guiding -> arrived. `guiding` stays true during a
// walk started from directions, so stopping it knows where to go back to.
//
// A blocked step is not a failure. The movement boundary (outline and collider) can stop the
// walk on cells the grid calls walkable; the walk then learns those cells (blocked-cells.ts),
// plans again from where the camera stands with them taken out of every planner tier, and goes
// on along the new route without a stop (walk-splice.ts, `FloorWalker.splice`). A walk that
// starts or goes on where the body does not fit (against or inside the mesh, or pushed off the
// floor) gets out first: its lead-in passes through (walk-guard.ts) instead of learning cells
// round a spot the route does not use. It says there is no way only after the whole chain failed
// with the learned cells applied (route-search.ts: the route's stop, then the destination afresh
// on every tier, every view-rule level and the standing point, from the snapped start and from a
// wider snap), and then once more with the learned cells forgotten, from where the camera stands;
// the message then says why in the scan's terms (RouteSearch.explainNoWay). A contact that
// teaches nothing new goes straight to those last steps, so the retries cannot spin. The walk is
// also planned again every WALK_REPLAN_M walked and whenever the camera strays
// from its path, and takes the new route when it differs. Following a visitor never shows an
// error while they move: a failed plan keeps the last route, the HUD says "Finding a way…", the
// whole chain runs as soon as they stand still (it can take a second, so never while they move or
// turn), and only its failure is shown (and tried again after they moved on).
// The learned cells are forgotten when the destination changes or the route is cleared.
//
// Events (on `window`, `detail` in brackets):
//   nav:go       {id: string, mode?: "walk" | "guide"}
//                               in: plan a route to the POI or room with this id; "walk" (the
//                               default, as the phone app sends it) walks it, "guide" gives directions
//   nav:route    {id, label, plan} out: a route was planned (plan: PlanFound)
//   nav:arrived  {id, kind}     out: the walk reached the destination (kind: "poi" | "room" | "point")
//   nav:stopped  {}             out: the walk was stopped before the end
//
// Frames: the camera and the minimap are in viewer space; planning is in the floor frame
// (metres). `NavKit` converts both ways.

import * as THREE from "three";
import type { FlyControls } from "../controls";
import type { Minimap } from "../minimap";
import { ASSET_BASE, type SceneMeta } from "../assets";
import type { Viewer } from "../viewer";
import { FloorWalker } from "./floor-walker";
import { loadBundle, type Grid, type GridWalk, type NavKit, type Poi, type Room, type Vec2 } from "./kit/navkit.js";
import { MinimapRouteLayer } from "./minimap-layer";
import type { Plan, PlanFound } from "./planner";
import { RoutePanel, isPoi } from "./route-panel";
import { searchPlaces } from "../poi/search";
import { ClearPlanner, clearPlannerFor, meshSurveyOfKit, type MeshSurvey } from "./clear-planner";
import { RouteView } from "./route-view";
import type { MeshCollider } from "../rooms/collision.ts";
import { ROUTE_COLOUR } from "./route-colour";
import { SightIndex, parseGlbTriangles } from "./sight.ts";
import { VIEW_RULES, type ViewTarget } from "./view-goal.ts";
import { BODY_RADIUS_M } from "../body.ts";
import { BlockedCells, NO_WAY, replanAfterContact } from "./blocked-cells.ts";
import { RouteSearch } from "./route-search.ts";
import { WalkGuard } from "./walk-guard.ts";
import { DirectionsHud } from "./directions-hud";
import { formatDistance, guide, instructionText, locateOnPolyline, polylineLengthM } from "./guidance.ts";
import { WALK_SHAPE } from "./clear-planner";
import { WALKING_SPEED_MPS, formatDuration } from "./planner";
import { continueWalk, takesReplan } from "./walk-splice.ts";

/** While the visitor moves, the route is planned again this often, seconds. */
const REPLAN_INTERVAL_S = 0.1;
/** A move shorter than this (metres) does not re-plan the route. */
const REPLAN_MOVE_M = 0.02;
/** Closer than this to the stop (metres, along the route), a visitor walking on their own has arrived. */
const ARRIVE_ON_FOOT_M = 0.3;
/** A guided walk is planned again after this many metres walked... */
const WALK_REPLAN_M = 0.25;
/** ...and whenever the camera is this far off the walk's path, metres. */
const WALK_STRAY_M = 0.06;
/** The walk takes the re-planned route when its length differs from the rest of the current one by more than this, metres. */
const WALK_DIFFERS_M = 0.15;
/** Nearer than this to the end (metres), the walk is not planned again: it is slowing down to stop. */
const WALK_REPLAN_END_M = 0.6;
/** Speeding up and slowing down of a walk planned again part-way, m/s² (the kit's walk uses 1.0). */
const WALK_ACCEL = 1.0;
/** At most this many contacts are learned for one destination (each must teach new cells as well). */
const MAX_CONTACTS = 80;
/**
 * While no way is found for a visitor who moves on their own, the whole chain (up to a second on
 * the Auditorium when there is no way) runs again at most this often, seconds, and only after they
 * moved this far, metres. The quick re-plan to the stop still runs on every move and recovers at once.
 */
const LOST_RETRY_S = 1;
const LOST_RETRY_MOVE_M = 1;
/** ...and only once the camera has stood still (not moved, not turned) this long, seconds. */
const LOST_STILL_S = 0.3;

interface Destination {
  /** POI or room id; null for a point picked on the plan. */
  id: string | null;
  label: string;
  item: Poi | Room | null;
  point: Vec2;
  /** For a POI with a known position: the route ends where the POI is in view (see `view-goal.ts`). */
  view: ViewTarget | null;
}

export interface DirectorHooks {
  /** Stop the walk under way and hand the camera to free fly (the new walk drives it from there). */
  ensureFreeMode(): void;
}

export class NavDirector {
  private readonly walker: FloorWalker;
  private readonly routeView: RouteView;
  private readonly layer = new MinimapRouteLayer();
  private readonly panel: RoutePanel;
  private kit: NavKit | null = null;
  /** The POI layer's kit, when it has been given (see useKit). */
  private placesKit: NavKit | null = null;
  private assetBase = "";
  private planner: ClearPlanner | null = null;
  /** Viewer-space mesh triangles (the collider's), set when the scene's mesh is loaded. */
  private meshTriangles: Float32Array | null = null;
  /** Every viewer-space mesh triangle, floors included (for the true floor of a scene with levels). */
  private meshSurfaces: Float32Array | null = null;
  /** Mesh clearance and levels per grid cell, computed once per scene and grid (clear-planner.ts). */
  private meshClear: { grid: Grid; survey: MeshSurvey } | null = null;
  /** The scene mesh for sight lines (floor frame); null when the scene has no mesh. */
  private sight: SightIndex | null = null;
  private plan: PlanFound | null = null;
  private destination: Destination | null = null;
  private walking = false;
  private token = 0;
  /** Where the camera was when the route was last planned (viewer space), and the time since. */
  private readonly plannedFrom = new THREE.Vector3();
  private sinceReplan = 0;
  private readonly hud: DirectionsHud;
  /** Directions mode (see the file comment); stays true during a walk started from it. */
  private guiding = false;
  /** The search for a way (route-search.ts): the planner, the sight index and the cells learned for this destination. */
  private search: RouteSearch | null = null;
  /** Contacts learned for this destination (at most MAX_CONTACTS). */
  private contacts = 0;
  /** Each step of the walk through the movement boundary, and the lead-in from a stuck spot (walk-guard.ts). */
  private readonly guard: WalkGuard;
  /** The mesh collider (for whether the body fits where the camera stands), when the scene has one. */
  private collider: MeshCollider | null = null;
  /** The walk under way (floor frame), and how far along it the route was last planned again, metres. */
  private currentWalk: GridWalk | null = null;
  private replannedAtM = 0;
  /**
   * Following the visitor found no way: the whole chain runs once the camera has stood still for
   * LOST_STILL_S (the HUD says "Finding a way…" meanwhile), then again at most every LOST_RETRY_S,
   * after they moved on. `seen` and `seenTurn`: the camera's pose when it last moved or turned.
   */
  private lost: { waitS: number; retryS: number; searched: boolean; from: THREE.Vector3; stillS: number; seen: THREE.Vector3; seenTurn: THREE.Quaternion } | null = null;
  /** For checks: how long the last re-plan took, milliseconds. */
  lastReplanMs = 0;
  /**
   * The route `planTo` found and what it was found from: the camera's pose and the planner (with
   * the learned cells). A walk asked for while all of these still hold walks it without planning
   * it again: "Walk to" on a label plans and walks in one go, and "Walk there" in the card follows
   * the route it shows.
   */
  private planned: { plan: PlanFound; position: THREE.Vector3; quaternion: THREE.Quaternion; planner: ClearPlanner | null } | null = null;

  constructor(
    private readonly viewer: Viewer,
    private readonly controls: FlyControls,
    private readonly minimap: Minimap,
    panelHost: HTMLElement,
    private readonly hooks: DirectorHooks,
  ) {
    this.walker = new FloorWalker(viewer.camera);
    this.routeView = new RouteView(viewer.scene);
    this.panel = new RoutePanel(panelHost, {
      onChoose: (id) => this.preview(id),
      onShowPlan: () => this.minimap.element.closest(".card")?.animate(
        [{ boxShadow: `0 0 0 0 ${ROUTE_COLOUR}00` }, { boxShadow: `0 0 0 3px ${ROUTE_COLOUR}bf` }, { boxShadow: `0 0 0 0 ${ROUTE_COLOUR}00` }],
        { duration: 700, iterations: 2, easing: "ease-in-out" },
      ),
      onWalk: () => this.startWalk(),
      onStop: () => this.stop(),
      onGuide: () => (this.guiding ? this.clear() : this.startGuide()),
    });
    this.hud = new DirectionsHud({
      onWalk: () => this.startWalk(),
      onStop: () => this.stop(),
      onEnd: () => this.clear(),
    });

    this.walker.onDone = () => this.arrive();
    this.guard = new WalkGuard({
      move: () => {
        const area = this.controls.area;
        return area ? (position, target) => area.move(position as THREE.Vector3, target as THREE.Vector3) : null;
      },
      free: (position) => this.bodyFits(position as THREE.Vector3),
      toFloor: (position) => viewerToFloorXY(this.kit!, position as THREE.Vector3),
      unitsPerMetre: () => this.kit?.viewerUnitsPerMetre ?? 1,
    });
    // Small collision corrections pass; a step the boundary stops is a contact (walk-guard.ts).
    this.walker.move = (position, target) => this.guard.step(position, target);
    // A blocked step learns the cells there and goes on along a route around them.
    this.walker.onBlocked = () => this.onContact();
    // The plan shows the route (orange, src/nav/route-colour.ts) and the viewer's own pointer.
    this.minimap.overlays.push(this.layer.draw);
    this.minimap.onPick = (x, z) => this.pickOnPlan(x, z);
    window.addEventListener("nav:go", (event) => {
      const { id, mode } = (event as CustomEvent<{ id: string; mode?: "walk" | "guide" }>).detail;
      if (mode === "guide") this.guideTo(id);
      else this.goTo(id);
    });
  }

  /** True while directions are given (also during a walk started from them). */
  get isGuiding(): boolean {
    return this.guiding;
  }

  get isWalking(): boolean {
    return this.walking;
  }

  /** Load the navigation bundle of a scene. Scenes without one just hide the panel. */
  async setScene(meta: SceneMeta): Promise<void> {
    const token = ++this.token;
    this.reset();

    this.assetBase = `${ASSET_BASE}/${meta.id}/`;
    const url = `${ASSET_BASE}/${meta.id}/${(meta as SceneMeta & { nav?: { url: string } }).nav?.url ?? "nav_bundle.json"}`;
    let kit: NavKit;
    try {
      kit = await loadBundle(url, { viewerFromWorld: meta.viewer_from_world });
    } catch (error) {
      console.info("no navigation data for this scene", error);
      return;
    }
    if (token !== this.token) return;

    this.kit = kit;
    this.planner = this.makePlanner(kit);
    this.syncSearch();
    this.sight = await this.loadSight(meta, token);
    if (token !== this.token) return;
    this.syncSearch();
    this.layer.setKit(kit);
    this.showPlaces(kit);
    // The POI layer's kit (POIs from pois.json, with the user's edits) replaces the bundle's.
    if (this.placesKit) this.useKit(this.placesKit);
  }

  /**
   * Use the scene's POIs as the POI layer has them (pois.json plus edits) for the destination
   * list, planning and the route's end. The grid and rooms are the bundle's in both kits.
   */
  useKit(kit: NavKit): void {
    this.placesKit = kit;
    if (!this.kit) return;
    this.kit = kit;
    this.planner = this.makePlanner(kit);
    this.syncSearch();
    this.layer.setKit(kit);
    this.showPlaces(kit);
  }

  /** The search follows the kit, the planner and the sight index; the learned cells stay. */
  private syncSearch(): void {
    const { kit, planner } = this;
    if (!kit || !planner) {
      this.search = null;
      return;
    }
    // The POI layer's kit shares the bundle's grid layout: the learned cells stay valid across it.
    if (!this.search || !sameGrid(this.search.kit.grid, kit.grid)) {
      this.search = new RouteSearch(kit, planner, this.sight, new BlockedCells(kit.grid, BODY_RADIUS_M));
    }
    this.search.kit = kit;
    this.search.base = planner;
    this.search.sight = this.sight;
  }

  /** True when the body fits at a viewer position: no overlap with the mesh, and on the planner's floor. */
  private bodyFits(position: THREE.Vector3): boolean {
    const kit = this.kit;
    const planner = this.planner;
    if (!kit || !planner) return true;
    const collider = this.collider;
    if (collider && collider.clearance(position) < collider.radius - 0.01 * kit.viewerUnitsPerMetre) return false;
    return planner.onAnyTier(viewerToFloorXY(kit, position));
  }

  /**
   * A planner whose routes keep the walker's clearance (BODY_RADIUS_M, src/body.ts) from the
   * room mesh (walls, furniture, glass): it plans on the grid cells at least that far from every
   * mesh triangle in the body's height band, and falls back to spacegen's grid where the mesh
   * closes a passage for that body (see clear-planner.ts). On a scene with local floors it plans
   * on levels first: down the stairs, never off a stage edge (levels.ts).
   */
  private makePlanner(kit: NavKit): ClearPlanner {
    const triangles = this.meshTriangles;
    if (!triangles) return clearPlannerFor(kit, null);
    // The POI layer's kit has its own grid object with the same cells: the survey is kept.
    if (!this.meshClear || !sameGrid(this.meshClear.grid, kit.grid)) {
      const survey = meshSurveyOfKit(kit, triangles, this.meshSurfaces);
      this.meshClear = { grid: kit.grid, survey };
      const levels = survey.levels;
      console.info(`route grid survey: ${survey.ms.toFixed(0)} ms${levels ? `, levels: ${levels.bridgeCount} bridge cells, ${levels.ledgeCount} ledge cells` : ""}`);
    }
    return clearPlannerFor(kit, this.meshClear.survey.clear, undefined, this.meshClear.survey.levels);
  }

  /**
   * The scene's mesh (viewer-space triangles, 9 numbers each) arrived or went: routes then keep
   * the body's clearance from it. Null plans on spacegen's grid alone. The collider built from it
   * keeps the route ribbon's edges off walls and furniture. Its `allTriangles` (every mesh
   * triangle, floors included, viewer space; src/rooms/mesh.ts) give a scene with local floors its levels.
   */
  setMesh(triangles: Float32Array | null, collider: MeshCollider | null = null): void {
    this.meshTriangles = triangles;
    this.meshSurfaces = triangles ? ((collider as (MeshCollider & { allTriangles?: Float32Array }) | null)?.allTriangles ?? null) : null;
    this.meshClear = null;
    this.collider = triangles ? collider : null;
    this.routeView.setOccluder(triangles);
    this.routeView.setCollider(collider);
    if (this.kit) this.planner = this.makePlanner(this.kit);
    this.syncSearch();
  }

  /** For checks: the tier of the last plan (0 = keeps the body's clearance from the mesh). */
  get lastPlanTier(): number | null {
    return this.plan && this.planner ? this.planner.tierOfPlan(this.plan) : null;
  }

  private showPlaces(kit: NavKit): void {
    const roomLabel = (id: string | null) => kit.rooms.find((room) => room.id === id)?.label ?? "No room";
    const roomPicture = (room: Room) => (room as Room & { room_images?: { thumbnail?: string }[] }).room_images?.[0]?.thumbnail;
    this.panel.setPlaces([
      ...kit.rooms
        .filter((room) => room.standing_point)
        .map((room) => ({ id: room.id, label: room.label, kind: "room" as const, caption: "Room", thumbnailUrl: roomPicture(room) ? `${this.assetBase}${roomPicture(room)}` : null })),
      // Every POI, also those without a standing spot (often behind a wall or furniture): the
      // route then ends where the place comes into view (planFrom), or says why there is none.
      ...[...kit.pois]
        .sort((a, b) => roomLabel(a.room).localeCompare(roomLabel(b.room)) || a.label.localeCompare(b.label))
        .map((poi) => ({ id: poi.id, label: poi.label, kind: "poi" as const, caption: roomLabel(poi.room), thumbnailUrl: kit.thumbnailUrl(poi) })),
    ]);
    this.panel.searchPlaces = (query) => searchPlaces(kit, query, 40).map((hit) => hit.id);
  }

  /** Plan a route to a POI or room and show it in the Walk to card. False when there is no route. */
  planPath(id: string): boolean {
    this.panel.setChoice(id);
    return this.preview(id);
  }

  /** Plan a route to a POI or room and walk it. */
  goTo(id: string): boolean {
    if (!this.preview(id)) return false;
    this.panel.setChoice(id);
    this.startWalk();
    return true;
  }

  /** Plan a route to a POI or room and give directions to it: the visitor walks it themselves. */
  guideTo(id: string): boolean {
    if (!this.preview(id)) return false;
    this.panel.setChoice(id);
    this.startGuide();
    return true;
  }

  /** Plan a route to a plan point (to the place there, if any) and give directions to it. */
  guideToPlanPoint(x: number, z: number): boolean {
    if (!this.pickOnPlan(x, z)) return false;
    this.startGuide();
    return true;
  }

  /**
   * Stop a walk in progress; the camera stays where it is and free fly resumes. A walk started
   * from directions goes back to directions.
   */
  stop(): void {
    if (!this.walking) return;
    this.finish();
    this.panel.setState(this.guiding ? "guiding" : this.plan ? "planned" : "idle");
    if (this.plan) this.panel.showPlan(this.plan, this.destination!.label);
    window.dispatchEvent(new CustomEvent("nav:stopped"));
  }

  /** Drop the route and the destination (Esc): nothing is planned or walked after this. */
  clear(): void {
    const had = this.plan !== null || this.destination !== null || this.walking;
    this.finish();
    this.endGuide();
    this.hud.hide();
    this.forgetBlocked();
    this.plan = null;
    this.destination = null;
    this.routeView.clear();
    this.layer.setPlan(null);
    this.layer.setSelected(null);
    this.minimap.pin = null;
    if (!had) return;
    this.panel.setChoice("");
    this.panel.clearPlan();
    this.panel.setState("idle");
  }

  /** True while a route or a destination is shown. */
  get hasRoute(): boolean {
    return this.plan !== null || this.destination !== null;
  }

  /** Once per frame, before the camera is rendered. */
  update(deltaTime: number): void {
    this.routeView.update(deltaTime);
    if (!this.walking) {
      this.followVisitor(deltaTime);
      this.updateGuidance();
      return;
    }
    if (!this.plan) return;

    this.walker.update(deltaTime);
    if (!this.walking) return;

    // The walk's rounded path is a little shorter than the plan: scale to the plan's length.
    const share = this.walker.totalM > 0 ? this.walker.distanceM / this.walker.totalM : 0;
    const walked = share * this.plan.length_m;
    this.routeView.setProgress(walked);
    this.layer.setProgress(walked);
    this.panel.showProgress(this.plan.length_m - walked, this.walker.remainingS);
    this.replanWalk(this.plan.length_m - walked);
    this.updateGuidance();
  }

  // ── Directions ──────────────────────────────────────────────────────

  /** Give directions along the shown route: the camera stays the visitor's. */
  private startGuide(): void {
    const destination = this.destination;
    if (!this.plan || !destination) return;
    if (this.walking) this.finish();
    this.guiding = true;
    this.lost = null;
    this.routeView.setLead(true);
    this.hud.show(destination.label, this.captionOf(destination));
    this.panel.setState("guiding");
    this.updateGuidance();
  }

  /** Directions are over (the HUD may still show the arrival or a problem: callers decide). */
  private endGuide(): void {
    this.guiding = false;
    this.lost = null;
    this.routeView.setLead(false);
  }

  /** The HUD's second line: a POI's room, "Room" for a room, the room of a plan point. */
  private captionOf(destination: Destination): string | null {
    const kit = this.kit;
    const item = destination.item;
    if (!kit) return null;
    if (item && isPoi(item)) return kit.rooms.find((room) => room.id === item.room)?.label ?? null;
    if (item) return "Room";
    return kit.roomAt(destination.point)?.label ?? null;
  }

  /** Once per frame while guiding: the HUD's arrow, distance, time and instruction (guidance.ts). */
  private updateGuidance(): void {
    const kit = this.kit;
    const plan = this.plan;
    if (!this.guiding || !kit || !plan || this.lost) return;
    const camera = this.viewer.camera;
    const yaw = new THREE.Euler().setFromQuaternion(camera.quaternion, "YXZ").y;
    const reading = guide(plan.polyline, viewerToFloorXY(kit, camera.position), kit.headingFromYaw(yaw), plan.levelChanges);
    this.hud.update({
      arrowDeg: (reading.arrowRad * 180) / Math.PI,
      instruction: instructionText(reading),
      action: reading.action,
      distance: formatDistance(reading.remainingM),
      time: `about ${formatDuration(reading.remainingM / WALKING_SPEED_MPS)}`,
      crossesDrop: plan.crossesDrop === true,
    });
  }

  // ── Planning around what the boundary blocks ────────────────────────

  /** The planner with the learned cells taken out (the base planner while none are learned). */
  private routePlanner(): ClearPlanner | null {
    return this.search?.planner() ?? this.planner;
  }

  /** A new destination, or none: no cells are known to be blocked. */
  private forgetBlocked(): void {
    this.search?.forget();
    this.contacts = 0;
  }

  /** The camera's floor point and heading (floor frame). */
  private cameraOnFloor(): { here: Vec2; heading: number } {
    const kit = this.kit!;
    const camera = this.viewer.camera;
    return { here: viewerToFloorXY(kit, camera.position), heading: kit.headingFromYaw(new THREE.Euler().setFromQuaternion(camera.quaternion, "YXZ").y) };
  }

  /** A route from the camera to the stop of `plan` (the same final view), with the learned cells taken out (route-search.ts). */
  planToStop(plan: PlanFound, from: Vec2 | null): Plan {
    return this.search ? this.search.planToStop(plan, from) : { ...NO_WAY, code: "start_unwalkable" };
  }

  /** Every way to the destination from where the camera stands, with the learned cells taken out (RouteSearch.planExhaustive). */
  planExhaustive(destination: Destination, previous: PlanFound | null): Plan {
    if (!this.search) return NO_WAY;
    const { here, heading } = this.cameraOnFloor();
    return this.search.planExhaustive(destination, previous, here, heading);
  }

  /** The whole chain, then once with the learned cells forgotten; a failure says why (RouteSearch.planOrExplain). */
  private planOrExplain(destination: Destination, previous: PlanFound | null): Plan {
    if (!this.search) return NO_WAY;
    const { here, heading } = this.cameraOnFloor();
    return this.search.planOrExplain(destination, previous, here, heading, this.contacts);
  }

  /**
   * The walk was stopped by the movement boundary: on a lead-in from a stuck spot it passes
   * through (walk-guard.ts); otherwise learn the cells, plan around them, go on. A contact that
   * teaches nothing new, or a chain that finds nothing with what was learned, goes to the last
   * try (planOrExplain); only its failure stops the walk.
   */
  private onContact(): void {
    const contact = this.guard.takeContact();
    if (contact === "pass") return;
    const destination = this.destination;
    const plan = this.plan;
    const search = this.search;
    if (!destination || !plan || !search) return;
    if (!contact || ++this.contacts > MAX_CONTACTS) {
      this.giveUp(this.planOrExplain(destination, null));
      return;
    }
    const started = performance.now();
    let result = replanAfterContact(search.blocked, contact, () => this.planExhaustive(destination, plan));
    if (!result || !result.found) result = this.planOrExplain(destination, plan);
    this.lastReplanMs = performance.now() - started;
    if (!result.found) {
      this.giveUp(result);
      return;
    }
    if (result.length_m < ARRIVE_ON_FOOT_M) {
      this.arrive();
      return;
    }
    this.spliceWalk(result);
  }

  /**
   * During a walk: plan again every WALK_REPLAN_M walked, or at once when the camera strays from
   * the walk's path, and go on along the new route when it differs from the rest of this one. A
   * failed plan keeps the walk (its route was clear so far; a contact plans exhaustively), and so
   * does a route across a drop when this one has none (walk-splice.ts takesReplan).
   */
  private replanWalk(remainingM: number): void {
    const kit = this.kit;
    const plan = this.plan;
    const walk = this.currentWalk;
    if (!kit || !plan || !walk || this.walker.blending) return;
    if (walk.length_m - this.walker.distanceM < WALK_REPLAN_END_M) return;
    const here = viewerToFloorXY(kit, this.viewer.camera.position);
    const strayed = locateOnPolyline(walk.path, here).offM > WALK_STRAY_M;
    if (!strayed && this.walker.distanceM - this.replannedAtM < WALK_REPLAN_M) return;

    this.replannedAtM = this.walker.distanceM;
    const started = performance.now();
    const result = this.planToStop(plan, this.startOf(here));
    this.lastReplanMs = performance.now() - started;
    if (!result.found || !takesReplan(plan, result, remainingM, strayed, WALK_DIFFERS_M)) return;
    this.spliceWalk(result);
  }

  /** Go on walking along `plan`, planned again from where the camera is, without a stop. */
  private spliceWalk(plan: PlanFound): void {
    const kit = this.kit!;
    const planner = this.routePlanner()!;
    const camera = this.viewer.camera;
    const here = viewerToFloorXY(kit, camera.position);
    // The route starts exactly under the camera (its first point is the snapped cell's centre).
    const first = plan.polyline[0];
    const rest = plan.polyline.length > 1 && Math.hypot(first[0] - here[0], first[1] - here[1]) < 2 * kit.grid.cell ? plan.polyline.slice(1) : plan.polyline;
    plan.polyline = [here, ...rest];
    plan.length_m = polylineLengthM(plan.polyline);
    plan.duration_s = plan.length_m / WALKING_SPEED_MPS;

    const heading = kit.headingFromYaw(new THREE.Euler().setFromQuaternion(camera.quaternion, "YXZ").y);
    const walk = continueWalk(planner.walk(plan, { startHeading: heading }), {
      startSpeed: this.walker.speedMps,
      speed: WALKING_SPEED_MPS,
      accel: WALK_ACCEL,
      lookAhead: WALK_SHAPE.lookAhead ?? 1.2,
      turnRate: WALK_SHAPE.turnRate ?? 1.6,
      startHeading: heading,
    });
    this.walker.splice(walk);
    this.guard.begin(camera.position);
    this.currentWalk = walk;
    this.replannedAtM = 0;
    this.plan = plan;
    this.routeView.show(kit, plan);
    this.routeView.setProgress(0);
    this.layer.setPlan(plan);
    if (this.destination) this.panel.showPlan(plan, this.destination.label);
  }

  /** No way is left after the whole chain: stop, drop the route and say why (in the HUD too when guiding). */
  private giveUp(failure: Plan): void {
    const message = failure.found ? NO_WAY.message : failure.message;
    const guided = this.guiding;
    this.clear();
    this.panel.showFailure(message);
    if (guided) this.hud.problem(message);
  }

  // ── Choosing and planning ───────────────────────────────────────────

  /** The scene mesh as a sight index, or null when the scene has none (routes then stop at the standing point). */
  private async loadSight(meta: SceneMeta, token: number): Promise<SightIndex | null> {
    try {
      const response = await fetch(`${ASSET_BASE}/${meta.id}/mesh_web.glb`);
      if (!response.ok) return null;
      const sight = new SightIndex(parseGlbTriangles(await response.arrayBuffer()));
      return token === this.token ? sight : null;
    } catch (error) {
      console.info("no mesh for sight lines; routes end at the standing point", error);
      return null;
    }
  }

  /** Plan and show a route to a place by id. Returns true when a route was found. */
  private preview(id: string): boolean {
    const kit = this.kit;
    const item = kit?.get(id);
    if (!kit || !item) return false;

    const view = isPoi(item) && this.sight ? viewTargetOf(item, kit) : null;
    const point = kit.resolvePoint(item);
    if (!point && !view) {
      this.panel.showFailure("This place has no walkable spot next to it, so there is no route to it.");
      return false;
    }
    return this.planTo({ id, label: item.label, item, point: point ?? item.centre_m.slice(0, 2) as Vec2, view });
  }

  /** The floor point under a plan point (viewer x, z): where that column meets the floor. */
  private floorOfPlan(kit: NavKit, x: number, z: number): Vec2 {
    const floorY = kit.frames.floorToViewer([0, 0, 0])[1];
    return kit.floorFromViewerPoint([x, floorY, z]);
  }

  /** What is at a plan point, for the plan's menu: the place there, else its room, else null. */
  describePlanPoint(x: number, z: number): { place: string | null; room: string | null } {
    const kit = this.kit;
    if (!kit) return { place: null, room: null };
    const floor = this.floorOfPlan(kit, x, z);
    return { place: this.layer.poiNear(floor)?.label ?? null, room: kit.roomAt(floor)?.label ?? null };
  }

  /** Plan a route to a plan point (to the place there, if any). False when there is no route. */
  pickOnPlan(x: number, z: number): boolean {
    const kit = this.kit;
    if (!kit) return false;
    const floor = this.floorOfPlan(kit, x, z);
    const poi = this.layer.poiNear(floor);
    if (this.walking) this.finish();

    if (poi) {
      this.panel.setChoice(poi.id);
      return this.preview(poi.id);
    }
    this.panel.setChoice("");
    return this.planTo({ id: null, label: "The spot you picked", item: null, point: floor, view: null });
  }

  /** Plan a route to a plan point and walk it at once. False when there is no route. */
  walkToPlanPoint(x: number, z: number): boolean {
    if (!this.pickOnPlan(x, z)) return false;
    this.startWalk();
    return true;
  }

  private planTo(destination: Destination): boolean {
    const kit = this.kit;
    const planner = this.planner;
    if (!kit || !planner) return false;
    this.finish();
    this.endGuide();
    this.hud.hide();
    if (!sameDestination(destination, this.destination)) this.forgetBlocked();

    const result = this.planOrExplain(destination, null);
    if (!result.found) {
      this.plan = null;
      this.destination = null;
      this.routeView.show(kit, null);
      this.layer.setPlan(null);
      this.panel.showFailure(result.message);
      return false;
    }

    this.destination = destination;
    this.plan = result;
    const camera = this.viewer.camera;
    this.planned = { plan: result, position: camera.position.clone(), quaternion: camera.quaternion.clone(), planner: this.routePlanner() };
    this.plannedFrom.copy(camera.position);
    this.sinceReplan = 0;
    this.routeView.show(kit, result);
    this.layer.setPlan(result);
    this.layer.setSelected(destination.id);
    this.panel.showPlan(result, destination.label);
    this.panel.setState("planned");
    window.dispatchEvent(new CustomEvent("nav:route", { detail: { id: destination.id, label: destination.label, plan: result } }));
    return true;
  }

  /** Where a route from floor point `here` starts (RouteSearch.startOf). */
  private startOf(here: Vec2): Vec2 | null {
    return this.search?.startOf(here) ?? null;
  }

  /**
   * The visitor moved on their own while a route is shown: plan again from where they stand to
   * the same stop (the same final view of a POI), at most every REPLAN_INTERVAL_S. A failed plan
   * keeps the last route and never shows an error at once: the whole chain (planExhaustive; the
   * HUD says "Finding a way…" meanwhile) runs once the camera stands still, and only its failure
   * is shown. It runs again at most every LOST_RETRY_S, after LOST_RETRY_MOVE_M of moving; the
   * quick plan runs on every move.
   */
  private followVisitor(deltaTime: number): void {
    const kit = this.kit;
    const plan = this.plan;
    const destination = this.destination;
    this.sinceReplan += deltaTime;
    if (!kit || !this.planner || !plan || !destination) return;
    const camera = this.viewer.camera.position;
    const lost = this.lost;
    if (lost) {
      lost.waitS += deltaTime;
      // The whole chain can take a second: it waits until the camera has stood still (neither
      // moved nor turned) for LOST_STILL_S, so it never holds up a frame of the visitor's own moving.
      const turn = this.viewer.camera.quaternion;
      if (camera.distanceTo(lost.seen) > 1e-4 * kit.viewerUnitsPerMetre || turn.angleTo(lost.seenTurn) > 1e-4) {
        lost.stillS = 0;
        lost.seen.copy(camera);
        lost.seenTurn.copy(turn);
      } else lost.stillS += deltaTime;
      const moved = !lost.searched || camera.distanceTo(lost.from) >= LOST_RETRY_MOVE_M * kit.viewerUnitsPerMetre;
      if (lost.waitS >= lost.retryS && moved && lost.stillS >= LOST_STILL_S) {
        this.searchWhileLost(lost, destination, plan);
        return;
      }
    }
    if (this.sinceReplan < REPLAN_INTERVAL_S) return;
    if (camera.distanceTo(this.plannedFrom) < REPLAN_MOVE_M * kit.viewerUnitsPerMetre) return;

    this.sinceReplan = 0;
    this.plannedFrom.copy(camera);
    const started = performance.now();
    const here = viewerToFloorXY(kit, camera);
    const result = this.planToStop(plan, this.startOf(here));
    this.lastReplanMs = performance.now() - started;
    if (!result.found) {
      this.lost ??= { waitS: 0, retryS: 0, searched: false, from: camera.clone(), stillS: 0, seen: camera.clone(), seenTurn: this.viewer.camera.quaternion.clone() };
      if (this.guiding && !this.lost.searched) this.hud.searching();
      return;
    }
    this.followWith(result);
  }

  /** The whole chain for a visitor whose route is lost; its failure is shown (in the HUD) only now. */
  private searchWhileLost(lost: NonNullable<NavDirector["lost"]>, destination: Destination, plan: PlanFound): void {
    const started = performance.now();
    const result = this.planOrExplain(destination, plan);
    this.lastReplanMs = performance.now() - started;
    if (result.found) {
      this.plannedFrom.copy(this.viewer.camera.position);
      this.followWith(result);
      return;
    }
    lost.searched = true;
    lost.waitS = 0;
    lost.retryS = LOST_RETRY_S;
    lost.from.copy(this.viewer.camera.position);
    if (this.guiding) this.hud.problem(result.message);
  }

  /** A route planned again for a visitor moving on their own: show it, or arrive when it is this short. */
  private followWith(result: PlanFound): void {
    const kit = this.kit!;
    this.lost = null;
    if (result.length_m < ARRIVE_ON_FOOT_M) {
      this.arrive();
      return;
    }
    this.plan = result;
    this.routeView.show(kit, result);
    this.layer.setPlan(result);
    if (this.destination) this.panel.showPlan(result, this.destination.label);
  }

  // ── Walking ─────────────────────────────────────────────────────────

  private startWalk(): void {
    const kit = this.kit;
    const destination = this.destination;
    if (!kit || !this.planner || !destination) return;

    // Re-plan from the camera's current spot: it may have moved since the route was shown (the
    // route planTo just found from this very pose is kept: planning is deterministic). From
    // directions, the route they follow is kept (it was planned from here a moment ago).
    if (this.guiding) {
      if (!this.planForWalkFromGuide(destination)) return;
    } else if (!this.plannedFromHere() && !this.planTo(destination)) return;
    const plan = this.plan!;
    const planner = this.routePlanner()!;

    this.hooks.ensureFreeMode();
    const yaw = new THREE.Euler().setFromQuaternion(this.viewer.camera.quaternion, "YXZ").y;
    // The walk's shape (wide corners, eased heading): WALK_SHAPE in clear-planner.ts.
    const walk = planner.walk(plan, { startHeading: kit.headingFromYaw(yaw) });

    // A view route turns to face the POI from its stop; other routes use the kit's view of the POI.
    const look = plan.view
      ? { yaw: kit.yawFromHeading(plan.view.finalHeadingRad), pitch: plan.view.finalPitchRad }
      : destination.item
        ? kit.flyTo(destination.item)
        : null;
    // The final view never looks down more steeply than the view rule allows (25 deg).
    this.walker.begin(kit, walk, look ? { yaw: look.yaw, pitch: Math.max(look.pitch, -VIEW_RULES.maxDownPitchRad) } : null);
    this.guard.begin(this.viewer.camera.position);
    this.currentWalk = walk;
    this.replannedAtM = 0;
    this.walking = true;
    this.controls.enabled = false;
    this.panel.setState("walking");
    if (this.guiding) this.hud.setWalking(true);
  }

  /** True when the shown route is the one planTo found from the camera's pose as it is now, with the same planner and learned cells. */
  private plannedFromHere(): boolean {
    const planned = this.planned;
    const camera = this.viewer.camera;
    return (
      !!planned &&
      !this.walking &&
      planned.plan === this.plan &&
      planned.planner === this.routePlanner() &&
      planned.position.equals(camera.position) &&
      planned.quaternion.equals(camera.quaternion)
    );
  }

  /** "Walk me there": the route from where the camera stands, keeping directions on. False (and the HUD says why) when there is none. */
  private planForWalkFromGuide(destination: Destination): boolean {
    const kit = this.kit!;
    const result = this.planOrExplain(destination, this.plan);
    if (!result.found) {
      this.hud.problem(result.message);
      return false;
    }
    this.lost = null;
    this.plan = result;
    this.plannedFrom.copy(this.viewer.camera.position);
    this.sinceReplan = 0;
    this.routeView.show(kit, result);
    this.layer.setPlan(result);
    this.panel.showPlan(result, destination.label);
    return true;
  }

  /** The walk reached the destination (or the visitor did, on foot). */
  private arrive(): void {
    const destination = this.destination;
    const guided = this.guiding;
    this.finish();
    this.endGuide();
    if (guided && destination) this.hud.arrived(destination.label);
    // The walk is over: take the route ribbon, the destination marker and the plan's route away.
    this.plan = null;
    this.routeView.clear();
    this.layer.setPlan(null);
    this.layer.setSelected(null);
    if (!destination) return;

    const kit = this.kit!;
    if (destination.item) {
      this.panel.showArrival(destination.item, isPoi(destination.item) ? kit.thumbnailUrl(destination.item) : null);
    } else {
      this.panel.setState("arrived");
    }
    window.dispatchEvent(
      new CustomEvent("nav:arrived", { detail: { id: destination.id, kind: destination.item ? (isPoi(destination.item) ? "poi" : "room") : "point" } }),
    );
  }

  /** Leave the walk: hand the camera back to free fly at its current pose. */
  private finish(): void {
    const wasWalking = this.walking;
    this.walking = false;
    this.walker.stop();
    this.currentWalk = null;
    this.guard.end();
    this.hud.setWalking(false);
    if (wasWalking) {
      this.controls.enabled = true;
      this.controls.syncFromCamera();
    }
    this.layer.setProgress(0);
    this.routeView.setProgress(0);
  }

  private reset(): void {
    this.finish();
    this.kit = null;
    this.placesKit = null;
    this.planner = null;
    this.sight = null;
    this.plan = null;
    this.planned = null;
    this.destination = null;
    this.routeView.clear();
    this.layer.setKit(null);
    this.panel.setPlaces([]);
    this.endGuide();
    this.hud.hide();
    this.forgetBlocked();
    this.search = null;
  }
}

/** True when two grids have the same cells (the bundle's kit and the POI layer's kit share them). */
function sameGrid(a: Grid, b: Grid): boolean {
  if (a === b) return true;
  if (a.nx !== b.nx || a.ny !== b.ny || a.cell !== b.cell || a.origin_xy[0] !== b.origin_xy[0] || a.origin_xy[1] !== b.origin_xy[1]) return false;
  for (let i = 0; i < a.walk.length; i++) if (a.walk[i] !== b.walk[i]) return false;
  return true;
}

/** Viewer-space point -> the floor point under it (floor frame, metres). */
function viewerToFloorXY(kit: NavKit, p: THREE.Vector3): Vec2 {
  return kit.floorFromViewerPoint([p.x, p.y, p.z]);
}

/** The same destination: the same place, or the same point on the plan. */
function sameDestination(a: Destination, b: Destination | null): boolean {
  return !!b && a.id === b.id && a.point[0] === b.point[0] && a.point[1] === b.point[1];
}

/** The view target of a POI: its centre and its box (its own surfaces do not block the view). */
function viewTargetOf(poi: Poi, kit: NavKit): ViewTarget {
  const box = poi.box;
  const centre = box.centre_m ?? poi.centre_m;
  const room = kit.rooms.find((r) => r.id === poi.room);
  return {
    id: poi.id,
    centre: poi.centre_m,
    box: box.size_m && box.yaw_rad !== undefined ? { centre, size: box.size_m, yawRad: box.yaw_rad } : null,
    room: room ? (room.polygon_m as [number, number][]) : null,
  };
}
