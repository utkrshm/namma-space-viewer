// The planned route in the 3D view: a soft ribbon on the floor with arrows moving towards the
// destination (route-ribbon.ts; the part already walked greys out) and a breathing waypoint
// marker at the destination (waypoint.ts).
//
// Frames: the plan is in the floor frame (metres); `NavKit` converts it to viewer space (y up,
// units = camera heights). Drawing is on top of the splat (no depth test), so the route stays
// visible behind furniture and walls.

import { ROUTE_COLOUR_HEX } from "./route-colour.ts";
import * as THREE from "three";
import { createRouteRibbon, type RouteRibbon } from "./route-ribbon";
import { createWaypoint, type Waypoint } from "./waypoint";
import type { NavKit, Vec3 } from "./kit/navkit.js";
import type { PlanFound } from "./planner";

const ROUTE_COLOR = ROUTE_COLOUR_HEX; // shared with the plan: src/nav/route-colour.ts
const WALKED_COLOR = 0x6b5a52;
const ARROW_COLOR = 0xffe08a;
/**
 * Full width of the ribbon, metres: 0.25 m either side of the route. Wider than the walker's
 * 0.2 m body radius (src/body.ts) on purpose; the edges are feathered, so it still reads soft.
 */
const ROUTE_WIDTH_M = 0.5;
/** Mesh triangles lying entirely below this height (m) are floor: they never hide the route. */
const OCCLUDER_FLOOR_CUT_M = 0.15;

export class RouteView {
  private line: RouteRibbon | null = null;
  private waypoint: Waypoint | null = null;
  private kit: NavKit | null = null;
  private readonly group = new THREE.Group();
  private clock = 0;
  private occluderTriangles: Float32Array | null = null;
  private occluder: { kit: NavKit; mesh: THREE.Mesh } | null = null;

  constructor(scene: THREE.Scene) {
    this.group.name = "route-view";
    scene.add(this.group);
  }

  /** Draw a plan (null clears it). */
  show(kit: NavKit, plan: PlanFound | null): void {
    this.clear();
    if (!plan) return;

    this.kit = kit;
    this.line = createRouteRibbon(kit, plan.polyline, { widthM: ROUTE_WIDTH_M, color: ROUTE_COLOR, walkedColor: WALKED_COLOR, arrowColor: ARROW_COLOR });
    this.waypoint = createWaypoint(kit.viewerUnitsPerMetre);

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
      this.group.add(occluder);
    }

    const end = plan.polyline[plan.polyline.length - 1];
    this.waypoint.setPosition(kit.frames.floorToViewer([end[0], end[1], 0]) as Vec3);
    this.group.add(this.line.object, this.waypoint.object);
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
