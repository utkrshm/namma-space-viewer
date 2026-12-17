// The planned route in the 3D view: a soft ribbon on the floor with arrows moving towards the
// destination (route-ribbon.ts; the part already walked greys out) and a breathing waypoint
// marker at the destination (waypoint.ts). In directions mode the next metres of chevrons lead
// (`setLead`): the route is planned again from the visitor's feet as they move, so they always
// lead on from where they stand.
//
// Frames: the plan is in the floor frame (metres); `NavKit` converts it to viewer space (y up,
// units = camera heights). Drawing is on top of the splat (no depth test), so the route stays
// visible behind furniture and walls.

import { ROUTE_COLOUR_HEX } from "./route-colour.ts";
import type { MeshCollider } from "../rooms/collision.ts";
import * as THREE from "three";
import { createRouteRibbon, type RouteRibbon } from "./route-ribbon";
import { createWaypoint, type Waypoint } from "./waypoint";
import type { NavKit, Vec3 } from "./kit/navkit.js";
import type { PlanFound } from "./planner";

const ROUTE_COLOR = ROUTE_COLOUR_HEX; // shared with the plan: src/nav/route-colour.ts
const WALKED_COLOR = 0x6b5a52;
const ARROW_COLOR = 0xffe08a;
/**
 * Full width of the ribbon, metres: 0.225 m either side of the route. Wider than the walker's
 * body radius (src/body.ts) on purpose; the edges are feathered, so it still reads soft.
 */
const ROUTE_WIDTH_M = 0.45;
/** Each edge of the ribbon stops this far short of walls and furniture, metres. */
const ROUTE_EDGE_GAP_M = 0.005;
/** Obstacles count for the ribbon from the floor up to about head height, metres. */
const OBSTACLE_TOP_M = 1.6;
/**
 * Clearance is measured once per cell of this size (metres) and kept, since the route is drawn
 * again every time the visitor moves (src/nav/director.ts) and mostly over the same floor.
 */
const CLEARANCE_CELL_M = 0.01;
/** Mesh triangles lying entirely below this height (m) are floor: they never hide the route. */
const OCCLUDER_FLOOR_CUT_M = 0.15;
/** In directions mode, the chevrons of this many metres ahead glow at full strength. */
const LEAD_M = 3;

export class RouteView {
  private line: RouteRibbon | null = null;
  private waypoint: Waypoint | null = null;
  private kit: NavKit | null = null;
  private readonly group = new THREE.Group();
  private clock = 0;
  private lead = 0;
  private occluderTriangles: Float32Array | null = null;
  private occluder: { kit: NavKit; mesh: THREE.Mesh } | null = null;
  private collider: MeshCollider | null = null;
  /** Measured clearance (metres) per floor cell, for one kit and collider. */
  private clearanceCache: { kit: NavKit; collider: MeshCollider; cells: Map<number, number> } | null = null;

  constructor(scene: THREE.Scene) {
    this.group.name = "route-view";
    scene.add(this.group);
  }

  /**
   * Draw a plan (null clears it). Drawing a new plan to the same kit keeps the destination marker
   * (and its breathing) and only replaces the ribbon.
   */
  show(kit: NavKit, plan: PlanFound | null): void {
    if (!plan || kit !== this.kit) this.clear();
    if (!plan) return;
    if (this.line) {
      this.group.remove(this.line.object);
      this.line.dispose();
    }

    this.kit = kit;
    this.line = createRouteRibbon(kit, plan.polyline, {
      widthM: ROUTE_WIDTH_M,
      color: ROUTE_COLOR,
      walkedColor: WALKED_COLOR,
      arrowColor: ARROW_COLOR,
      clearance: this.clearanceFor(kit) ?? undefined,
      edgeGapM: ROUTE_EDGE_GAP_M,
    });
    this.line.update(this.clock);
    this.line.setLead(this.lead);
    const freshWaypoint = !this.waypoint;
    this.waypoint ??= createWaypoint(kit.viewerUnitsPerMetre);

    // The splat is drawn in its own canvas and leaves no depth here, so without help the ribbon
    // shows through walls and furniture. An invisible copy of the scene mesh (floor left out)
    // writes depth first, and the ribbon and the destination marker are depth-tested against it:
    // the parts behind a wall, a door or a cabinet are hidden.
    const occluder = this.occluderFor(kit);
    if (occluder) {
      for (const part of [this.line.object, this.waypoint.object]) part.traverse((object) => {
        const material = (object as THREE.Mesh).material as THREE.Material | undefined;
        if (material) material.depthTest = true;
      });
      if (occluder.parent !== this.group) this.group.add(occluder);
    }

    const end = plan.polyline[plan.polyline.length - 1];
    this.waypoint.setPosition(kit.frames.floorToViewer([end[0], end[1], 0]) as Vec3);
    this.group.add(this.line.object);
    if (freshWaypoint) this.group.add(this.waypoint.object);
  }

  /** Directions mode on or off: the next LEAD_M metres of chevrons stand out (kept for later routes). */
  setLead(on: boolean): void {
    this.lead = on ? LEAD_M : 0;
    this.line?.setLead(this.lead);
  }

  /** Grey the first `distanceM` metres. */
  setProgress(distanceM: number): void {
    this.line?.setProgress(distanceM);
  }

  /** Once per frame; moves the route's arrows and animates the destination marker. */
  update(deltaTime: number): void {
    this.clock += deltaTime;
    this.line?.update(this.clock);
    this.waypoint?.update(this.clock);
  }

  clear(): void {
    this.line?.dispose();
    this.waypoint?.dispose();
    this.group.clear();
    this.line = null;
    this.waypoint = null;
    this.kit = null;
  }

  /**
   * The scene's mesh (viewer-space triangles, 9 numbers each; null when it has none) that hides
   * the parts of the route behind walls and furniture.
   */
  setOccluder(triangles: Float32Array | null): void {
    this.occluderTriangles = triangles;
    if (this.occluder) {
      this.group.remove(this.occluder.mesh);
      this.occluder.mesh.geometry.dispose();
      (this.occluder.mesh.material as THREE.Material).dispose();
      this.occluder = null;
    }
  }

  /** The scene's collider (null when it has no mesh): the ribbon's edges keep clear of what it holds. */
  setCollider(collider: MeshCollider | null): void {
    this.collider = collider;
  }

  /**
   * Metres from a floor-frame point to the nearest wall or piece of furniture between the floor
   * and head height, capped at the collider's body radius (it looks no further), or null without
   * a collider.
   */
  private clearanceFor(kit: NavKit): ((x: number, y: number) => number) | null {
    const collider = this.collider;
    if (!collider) return null;
    const unit = kit.viewerUnitsPerMetre;
    const top = collider.floorY + OBSTACLE_TOP_M * unit;
    if (this.clearanceCache?.kit !== kit || this.clearanceCache.collider !== collider) this.clearanceCache = { kit, collider, cells: new Map() };
    const cells = this.clearanceCache.cells;
    // A point is at most half a cell's diagonal from its cell's centre, where it was measured.
    const slack = CLEARANCE_CELL_M * Math.SQRT1_2;
    return (x, y) => {
      const i = Math.round(x / CLEARANCE_CELL_M), j = Math.round(y / CLEARANCE_CELL_M);
      const key = i * 1_000_003 + j;
      let free = cells.get(key);
      if (free === undefined) {
        const p = kit.floorToViewer([i * CLEARANCE_CELL_M, j * CLEARANCE_CELL_M, 0]);
        free = Math.min(collider.clearance({ x: p[0], y: top, z: p[2] }), collider.radius) / unit;
        cells.set(key, free);
      }
      return Math.max(0, free - slack);
    };
  }

  /** Depth-only mesh of the occluder triangles minus the floor, built once per kit. */
  private occluderFor(kit: NavKit): THREE.Mesh | null {
    const triangles = this.occluderTriangles;
    if (!triangles || triangles.length < 9) return null;
    if (this.occluder?.kit === kit) return this.occluder.mesh;
    this.setOccluder(triangles);

    const cut = OCCLUDER_FLOOR_CUT_M * kit.viewerUnitsPerMetre; // viewer y is height above the floor
    const kept: number[] = [];
    for (let i = 0; i + 8 < triangles.length; i += 9) {
      if (triangles[i + 1] < cut && triangles[i + 4] < cut && triangles[i + 7] < cut) continue;
      for (let k = 0; k < 9; k++) kept.push(triangles[i + k]);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(kept, 3));
    const material = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: true, depthTest: true, side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = "route-occluder";
    mesh.renderOrder = 850; // before the route (900 and above)
    mesh.frustumCulled = false;
    this.occluder = { kit, mesh };
    return mesh;
  }

  get visible(): boolean {
    return this.kit !== null;
  }
}
