// Walk mode: the camera stays at eye height on the walkable floor grid and slides along
// obstacles (kit.clampMoveViewer). It is a `Mover` for FlyControls, next to the building
// outline that free fly uses by default.

import * as THREE from "three";
import type { Mover } from "../controls";
import type { NavKit } from "./kit/navkit.js";

const SNAP_LIMIT_M = 8; // how far the camera may be moved onto the floor when walk mode starts

export class FloorWalker implements Mover {
  constructor(private readonly kit: NavKit) {}

  /** Move onto the nearest walkable cell. False when there is none within 8 m. */
  snap(position: THREE.Vector3): boolean {
    const here = this.kit.floorFromViewerPoint(position.toArray());
    const spot = this.kit.nearestWalkable(here, SNAP_LIMIT_M);
    if (!spot) return false;
    const [x, , z] = this.kit.floorToViewer([spot.xy[0], spot.xy[1], 0]);
    position.set(x, this.kit.eyeHeight(), z);
    return true;
  }

  move(position: THREE.Vector3, target: THREE.Vector3): void {
    const goal: [number, number, number] = [target.x, this.kit.eyeHeight(), target.z];
    const result = this.kit.clampMoveViewer(position.toArray(), goal);
    position.set(result.position[0], this.kit.eyeHeight(), result.position[2]);
  }
}
