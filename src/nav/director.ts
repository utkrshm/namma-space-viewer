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
// Events (on `window`, `detail` in brackets):
//   nav:go       {id: string}   in: plan a route to the POI or room with this id and walk it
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
import { loadBundle, type Grid, type NavKit, type Poi, type Room, type Vec2 } from "./kit/navkit.js";
import { MinimapRouteLayer } from "./minimap-layer";
import type { Plan, PlanFound } from "./planner";
import { RoutePanel, isPoi } from "./route-panel";
import { searchPlaces } from "../poi/search";
import { ClearPlanner, clearPlannerFor, meshSurveyOfKit, type MeshSurvey } from "./clear-planner";
import { RouteView } from "./route-view";
import type { MeshCollider } from "../rooms/collision.ts";
import { ROUTE_COLOUR } from "./route-colour";
import { SightIndex, parseGlbTriangles } from "./sight.ts";
import { RELAXED, VIEW_RULES, ViewGoal, type ViewTarget } from "./view-goal.ts";

/** How far from walkable floor the camera may stand and still start a walk, metres. */
const START_SNAP_M = 1.5;
/** While the visitor moves, the route is planned again this often, seconds. */
const REPLAN_INTERVAL_S = 0.1;
/** A move shorter than this (metres) does not re-plan the route. */
const REPLAN_MOVE_M = 0.02;
/** Closer than this to the stop (metres, along the route), a visitor walking on their own has arrived. */
const ARRIVE_ON_FOOT_M = 0.3;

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
  /** Make sure the camera is in free-fly mode (the walk drives the camera there). */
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
    });

    this.walker.onDone = () => this.arrive();
    this.walker.move = (position, target) => {
      const area = this.controls.area;
      if (!area) position.copy(target);
      else area.move(position, target);
      // Allow small collision corrections, but don't advance a walk through a blocked wall.
      return Math.hypot(position.x - target.x, position.z - target.z) <= 0.02 * (this.kit?.viewerUnitsPerMetre ?? 1);
    };
    this.walker.onBlocked = () => {
      this.clear();
      this.panel.showFailure("The walk stopped because the route is blocked by the scene geometry.");
    };
    // The plan shows the route (orange, src/nav/route-colour.ts) and the viewer's own pointer.
    this.minimap.overlays.push(this.layer.draw);
    this.minimap.onPick = (x, z) => this.pickOnPlan(x, z);
    window.addEventListener("nav:go", (event) => this.goTo((event as CustomEvent<{ id: string }>).detail.id));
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
    this.sight = await this.loadSight(meta, token);
    if (token !== this.token) return;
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
    this.layer.setKit(kit);
    this.showPlaces(kit);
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
    this.routeView.setOccluder(triangles);
    this.routeView.setCollider(collider);
    if (this.kit) this.planner = this.makePlanner(this.kit);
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

  /** Stop a walk in progress; the camera stays where it is and free fly resumes. */
  stop(): void {
    if (!this.walking) return;
    this.finish();
    this.panel.setState(this.plan ? "planned" : "idle");
    if (this.plan) this.panel.showPlan(this.plan, this.destination!.label);
    window.dispatchEvent(new CustomEvent("nav:stopped"));
  }

  /** Drop the route and the destination (Esc): nothing is planned or walked after this. */
  clear(): void {
    const had = this.plan !== null || this.destination !== null || this.walking;
    this.finish();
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

    const result = this.planFrom(destination);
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
    this.plannedFrom.copy(this.viewer.camera.position);
    this.sinceReplan = 0;
    this.routeView.show(kit, result);
    this.layer.setPlan(result);
    this.layer.setSelected(destination.id);
    this.panel.showPlan(result, destination.label);
    this.panel.setState("planned");
    window.dispatchEvent(new CustomEvent("nav:route", { detail: { id: destination.id, label: destination.label, plan: result } }));
    return true;
  }

  /**
   * Plan from where the camera stands (snapped to the nearest walkable floor). A POI with a view
   * target ends at the first spot from which it is in view; anything else ends at the point.
   */
  private planFrom(destination: Destination): Plan {
    const kit = this.kit!;
    const planner = this.planner!;
    const here = kit.floorFromViewerPoint([this.viewer.camera.position.x, this.viewer.camera.position.y, this.viewer.camera.position.z]);
    const start = this.startOf(here);
    const from = start ?? here; // an unwalkable start fails with the "not on a walkable spot" message
    if (destination.view && this.sight) {
      const yaw = new THREE.Euler().setFromQuaternion(this.viewer.camera.quaternion, "YXZ").y;
      return planner.planToView(
        from,
        RELAXED.map((level) => new ViewGoal(this.sight!, destination.view!, level.rules, (xy) => planner.walkable(xy))),
        kit.headingFromYaw(yaw),
        destination.point,
        RELAXED.map((level) => level.relaxed),
      );
    }
    return planner.plan(from, destination.point);
  }

  /**
   * Where a route from floor point `here` starts: the nearest walkable floor within START_SNAP_M,
   * or null. On a scene with levels a spot on the planner's own cells (the stairs between two
   * levels, which spacegen's grid leaves out) is used as it is, so the route does not start on
   * the level above or below.
   */
  private startOf(here: Vec2): Vec2 | null {
    if (this.planner?.levels && this.planner.walkable(here)) return here;
    return this.kit!.nearestWalkable(here, START_SNAP_M)?.xy ?? null;
  }

  /**
   * The visitor moved on their own while a route is shown: plan again from where they stand to
   * the same stop, at most every REPLAN_INTERVAL_S. A failed plan keeps the last route.
   */
  private followVisitor(deltaTime: number): void {
    const kit = this.kit;
    const planner = this.planner;
    const plan = this.plan;
    const destination = this.destination;
    this.sinceReplan += deltaTime;
    if (!kit || !planner || !plan || !destination) return;
    if (this.sinceReplan < REPLAN_INTERVAL_S) return;
    const camera = this.viewer.camera.position;
    if (camera.distanceTo(this.plannedFrom) < REPLAN_MOVE_M * kit.viewerUnitsPerMetre) return;

    this.sinceReplan = 0;
    this.plannedFrom.copy(camera);
    const here = kit.floorFromViewerPoint([camera.x, camera.y, camera.z]);
    const start = this.startOf(here);
    if (!start) return;
    const stop = plan.polyline[plan.polyline.length - 1] as Vec2;
    const result = planner.plan(start, stop);
    if (!result.found) return;
    if (plan.view) result.view = plan.view; // the same stop, the same final view of the POI

    if (result.length_m < ARRIVE_ON_FOOT_M) {
      this.arrive();
      return;
    }
    this.plan = result;
    this.routeView.show(kit, result);
    this.layer.setPlan(result);
    this.panel.showPlan(result, destination.label);
  }

  // ── Walking ─────────────────────────────────────────────────────────

  private startWalk(): void {
    const kit = this.kit;
    const planner = this.planner;
    const destination = this.destination;
    if (!kit || !planner || !destination) return;

    // Re-plan from the camera's current spot: it may have moved since the route was shown.
    if (!this.planTo(destination)) return;
    const plan = this.plan!;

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
    this.walking = true;
    this.controls.enabled = false;
    this.panel.setState("walking");
  }

  /** The walk reached the destination. */
  private arrive(): void {
    const destination = this.destination;
    this.finish();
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
    this.destination = null;
    this.routeView.clear();
    this.layer.setKit(null);
    this.panel.setPlaces([]);
  }
}

/** True when two grids have the same cells (the bundle's kit and the POI layer's kit share them). */
function sameGrid(a: Grid, b: Grid): boolean {
  if (a === b) return true;
  if (a.nx !== b.nx || a.ny !== b.ny || a.cell !== b.cell || a.origin_xy[0] !== b.origin_xy[0] || a.origin_xy[1] !== b.origin_xy[1]) return false;
  for (let i = 0; i < a.walk.length; i++) if (a.walk[i] !== b.walk[i]) return false;
  return true;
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
