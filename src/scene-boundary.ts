// Combine the splat's outer outline with mesh collision. If the outline is unavailable,
// the splat's bounds are the last-resort horizontal boundary.
import * as THREE from "three";
import { isGrounded, type Boundary, type GroundedBoundary, type WalkableArea } from "./walkable.ts";

type Bounds = { min: number[]; max: number[] };

class SceneBoundary implements Boundary {
  protected readonly outline: WalkableArea | null;
  protected readonly mesh: Boundary | null;
  private readonly bounds: Bounds;

  // Plain fields, not parameter properties: Node's type stripping (the tests) does not run those.
  constructor(outline: WalkableArea | null, mesh: Boundary | null, bounds: Bounds) {
    this.outline = outline;
    this.mesh = mesh;
    this.bounds = bounds;
  }

  floorAt(x: number, z: number): number {
    return this.mesh?.floorAt?.(x, z) ?? this.outline?.floorAt(x, z) ?? 0;
  }

  nearest(x: number, z: number): { x: number; z: number } {
    if (this.outline) return this.outline.nearest(x, z);
    return { x: THREE.MathUtils.clamp(x, this.bounds.min[0], this.bounds.max[0]), z: THREE.MathUtils.clamp(z, this.bounds.min[2], this.bounds.max[2]) };
  }

  protected contains(x: number, z: number): boolean {
    return this.outline ? this.outline.contains(x, z) : x >= this.bounds.min[0] && x <= this.bounds.max[0] && z >= this.bounds.min[2] && z <= this.bounds.max[2];
  }

  move(position: THREE.Vector3, target: THREE.Vector3, feetY?: number): void {
    // A teleport or capture path can leave the camera outside the outline.
    if (!this.contains(position.x, position.z)) {
      const point = this.nearest(position.x, position.z);
      position.x = point.x;
      position.z = point.z;
    }
    const dx = target.x - position.x, dy = target.y - position.y, dz = target.z - position.z;
    // Short steps keep the mesh's sliding/push-out from bypassing a thin outline wall.
    const steps = this.mesh && this.outline ? Math.max(1, Math.ceil(Math.hypot(dx, dz) / (this.outline.cellSize * 0.5))) : 1;
    const offset = new THREE.Vector3(dx / steps, dy / steps, dz / steps);
    const before = new THREE.Vector3(), next = new THREE.Vector3(), probe = new THREE.Vector3();
    for (let i = 0; i < steps; i++) {
      before.copy(position);
      next.copy(position).add(offset);
      if (this.outline) {
        probe.copy(position);
        this.outline.move(probe, next);
        next.copy(probe);
      }
      else {
        const point = this.nearest(next.x, next.z);
        next.x = point.x;
        next.z = point.z;
        if (!this.mesh) next.y = THREE.MathUtils.clamp(next.y, this.bounds.min[1], this.bounds.max[1]);
      }
      // The mesh supplies its own floor and ceiling limits when present.
      if (this.mesh) {
        next.y = before.y + dy / steps;
        if (isGrounded(this.mesh)) this.mesh.move(position, next, feetY);
        else this.mesh.move(position, next);
        if (this.outline) {
          this.outline.move(probe.copy(before), position);
          if (Math.hypot(probe.x - position.x, probe.z - position.z) > 1e-7) position.copy(before);
        }
        if (!this.contains(position.x, position.z)) position.copy(before);
      } else position.copy(next);
    }
  }
}

class GroundedSceneBoundary extends SceneBoundary implements GroundedBoundary {
  private readonly ground: GroundedBoundary;

  constructor(outline: WalkableArea | null, ground: GroundedBoundary, bounds: Bounds) {
    super(outline, ground, bounds);
    this.ground = ground;
  }
  get floorY(): number { return this.ground.floorY; }
  get unitsPerMetre(): number { return this.ground.unitsPerMetre; }
  groundBelow(x: number, y: number, z: number): number { return this.ground.groundBelow(x, y, z); }
}

export function sceneBoundary(outline: WalkableArea | null, mesh: Boundary | null, bounds: Bounds): Boundary {
  return isGrounded(mesh) ? new GroundedSceneBoundary(outline, mesh, bounds) : new SceneBoundary(outline, mesh, bounds);
}
