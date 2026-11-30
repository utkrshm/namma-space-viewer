// The route as drawn in the 3D view: a ribbon on the floor and a beacon at the destination.
// Both come from the kit's three.js helpers.

import * as THREE from "three";
import { createBeacon, createRouteLine, type Beacon, type RouteLine } from "./kit/navkit-three.js";
import type { NavKit, NavRoute, NavRouteFound, Vec2 } from "./kit/navkit.js";

const RIBBON_WIDTH_M = 0.35;
const RIBBON_LIFT = 0.012; // viewer units above the floor (floor is y = 0)

export class RouteView {
  private readonly line: RouteLine;
  private readonly beacon: Beacon;
  private readonly group = new THREE.Group();

  constructor(kit: NavKit, scene: THREE.Scene) {
    this.line = createRouteLine(THREE, kit, null, { widthM: RIBBON_WIDTH_M, lift: RIBBON_LIFT });
    this.beacon = createBeacon(THREE);
    this.group.add(this.line.object, this.beacon.object);
    scene.add(this.group);
  }

  show(kit: NavKit, route: NavRouteFound): void {
    this.line.update(route);
    this.beacon.setPosition(route.polylineViewer[route.polylineViewer.length - 1]);
    if (import.meta.env.DEV) assertOnWalkableCells(kit, route);
  }

  /** Grey the part of the route already walked. */
  setProgress(distanceM: number): void {
    this.line.setProgress(distanceM);
  }

  clear(): void {
    this.line.update(null);
    this.beacon.setPosition(null);
  }

  update(timeS: number): void {
    this.beacon.update(timeS);
  }

  dispose(): void {
    this.group.removeFromParent();
    this.line.dispose();
    this.beacon.dispose();
  }
}

/** Development check: no point of the route lies on a blocked cell of the grid. */
function assertOnWalkableCells(kit: NavKit, route: NavRoute): void {
  if (!route.found) return;
  const step = kit.grid.cell / 2;
  const blocked: Vec2[] = [];
  for (let i = 1; i < route.polyline.length; i++) {
    const [ax, ay] = route.polyline[i - 1];
    const [bx, by] = route.polyline[i];
    const count = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / step));
    for (let k = 0; k <= count; k++) {
      const point: Vec2 = [ax + ((bx - ax) * k) / count, ay + ((by - ay) * k) / count];
      if (!kit.isWalkable(point)) blocked.push(point);
    }
  }
  if (blocked.length) console.error(`route crosses ${blocked.length} blocked grid samples`, blocked.slice(0, 5));
}
