// The planned route in the 3D view: a ribbon on the floor (the part already walked greys out)
// and a pulsing marker at the destination.
//
// Frames: the plan is in the floor frame (metres); `NavKit` converts it to viewer space (y up,
// units = camera heights). Drawing is on top of the splat (no depth test), so the route stays
// visible behind furniture and walls.

import { ROUTE_COLOUR_HEX } from "./route-colour.ts";
import * as THREE from "three";
import { createBeacon, createRouteLine, type Beacon, type RouteLine } from "./kit/navkit-three.js";
import type { NavKit, NavRouteFound, Vec3 } from "./kit/navkit.js";
import type { PlanFound } from "./planner";

const ROUTE_COLOR = ROUTE_COLOUR_HEX; // shared with the plan: src/nav/route-colour.ts
const WALKED_COLOR = 0x6b5a52;
const BEACON_COLOR = 0xffc857;

export class RouteView {
  private line: RouteLine | null = null;
  private beacon: Beacon | null = null;
  private kit: NavKit | null = null;
  private readonly group = new THREE.Group();
  private clock = 0;

  constructor(scene: THREE.Scene) {
    this.group.name = "route-view";
    scene.add(this.group);
  }

  /** Draw a plan (null clears it). */
  show(kit: NavKit, plan: PlanFound | null): void {
    this.clear();
    if (!plan) return;

    this.kit = kit;
    this.line = createRouteLine(THREE, kit, asKitRoute(kit, plan), { widthM: 0.3, color: ROUTE_COLOR, walkedColor: WALKED_COLOR });
    this.beacon = createBeacon(THREE, { color: BEACON_COLOR, radius: 0.18, height: 0.9 });

    const end = plan.polyline[plan.polyline.length - 1];
    this.beacon.setPosition(kit.frames.floorToViewer([end[0], end[1], 0]) as Vec3);
    this.group.add(this.line.object, this.beacon.object);
  }

  /** Grey the first `distanceM` metres. */
  setProgress(distanceM: number): void {
    this.line?.setProgress(distanceM);
  }

  /** Once per frame; animates the destination marker. */
  update(deltaTime: number): void {
    this.clock += deltaTime;
    this.beacon?.update(this.clock);
  }

  clear(): void {
    this.line?.dispose();
    this.beacon?.dispose();
    this.group.clear();
    this.line = null;
    this.beacon = null;
    this.kit = null;
  }

  get visible(): boolean {
    return this.kit !== null;
  }
}

/** The kit's route type for a plan: the same polyline, plus its viewer-space copy. */
function asKitRoute(kit: NavKit, plan: PlanFound): NavRouteFound {
  return {
    ...plan,
    polylineViewer: plan.polyline.map(([x, y]) => kit.frames.floorToViewer([x, y, 0]) as Vec3),
    length_viewer: plan.length_m * kit.viewerUnitsPerMetre,
    start_cell: [0, 0],
    goal_cell: [0, 0],
  };
}
