// Keeps the free-fly camera inside the building's outer walls, using walkable.png from
// tools/walkable.py.
//
// The map is a top-down grid in viewer space (image right = +x, image down = +z), white
// where the camera may go. Heights are limited to meta.walkable.y (floor to ceiling), measured
// from the local floor under the camera when `floorAt` is set (src/floor-height.ts).

import * as THREE from "three";
import type { SceneMeta } from "./assets";

type WalkableInfo = SceneMeta["walkable"];

/** What free fly asks of a movement boundary: the building outline (`WalkableArea`) or the
 * scene's mesh (`MeshCollider`, `src/rooms/`). */
export interface Boundary {
  /** Move `position` toward `target` without passing a wall. */
  move(position: THREE.Vector3, target: THREE.Vector3): void;
  /** The allowed point nearest to (x, z), for jumps from the minimap. */
  nearest(x: number, z: number): { x: number; z: number };
  /** Viewer y of the floor under (x, z) when the floor is not one plane; free fly keeps its height above it. */
  floorAt?(x: number, z: number): number;
}

/**
 * A boundary that also knows the surfaces the body can stand on (the scene's mesh): free fly can
 * then jump, land on furniture and fall off its edges (src/controls.ts).
 */
export interface GroundedBoundary extends Boundary {
  /** Like `move`; with `feetY` the body stands on what is under its feet (see MeshCollider.move). */
  move(position: THREE.Vector3, target: THREE.Vector3, feetY?: number): void;
  /** Viewer y of the highest surface under (x, z) at or below `y`; the floor where there is none. */
  groundBelow(x: number, y: number, z: number): number;
  /** Viewer y of the floor plane (floor frame z = 0). */
  readonly floorY: number;
  /** Viewer y of the floor under (x, z): the local floor on tiered scenes, else floorY. */
  floorAt(x: number, z: number): number;
  readonly unitsPerMetre: number;
}

export function isGrounded(boundary: Boundary | null): boundary is GroundedBoundary {
  return !!boundary && typeof (boundary as Partial<GroundedBoundary>).groundBelow === "function";
}

const SUBSTEP = 0.5; // longest move tested at once, in cells, so fast moves cannot skip a wall

export class WalkableArea implements Boundary {
  /** Viewer y of the local floor under (x, z) (src/floor-height.ts), or null for the floor plane at y = 0. */
  localFloor: ((x: number, z: number) => number) | null = null;

  private readonly info: WalkableInfo;
  private readonly cells: Uint8Array;

  // Plain fields, not parameter properties: Node's type stripping (the tests) does not run those.
  private constructor(info: WalkableInfo, cells: Uint8Array) {
    this.info = info;
    this.cells = cells;
  }

  static async load(info: WalkableInfo, url: string): Promise<WalkableArea> {
    const image = new Image();
    image.src = url;
    await image.decode();

    const canvas = document.createElement("canvas");
    canvas.width = info.width;
    canvas.height = info.height;
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    context.drawImage(image, 0, 0);
    const rgba = context.getImageData(0, 0, info.width, info.height).data;

    const cells = new Uint8Array(info.width * info.height);
    for (let i = 0; i < cells.length; i++) cells[i] = rgba[i * 4] > 127 ? 1 : 0;
    return new WalkableArea(info, cells);
  }

  get cellSize(): number {
    return (this.info.x[1] - this.info.x[0]) / this.info.width;
  }

  /** Viewer y of the floor under (x, z): the local floor when known, else 0. */
  floorAt(x: number, z: number): number {
    return this.localFloor ? this.localFloor(x, z) : 0;
  }

  contains(x: number, z: number): boolean {
    const col = Math.floor((x - this.info.x[0]) / this.cellSize);
    const row = Math.floor((z - this.info.z[0]) / this.cellSize);
    if (col < 0 || row < 0 || col >= this.info.width || row >= this.info.height) return false;
    return this.cells[row * this.info.width + col] === 1;
  }

  /**
   * Move `position` toward `target` without leaving the area. A move blocked by the outer
   * wall keeps the part along the wall, so the camera slides instead of sticking. A camera
   * that starts outside the area moves freely until it is back inside.
   */
  move(position: THREE.Vector3, target: THREE.Vector3): void {
    const [low, high] = this.info.y;

    const dx = target.x - position.x;
    const dz = target.z - position.z;
    const steps = Math.max(1, Math.ceil(Math.hypot(dx, dz) / (this.cellSize * SUBSTEP)));
    let { x, z } = position;
    for (let i = 0; i < steps; i++) {
      const sx = dx / steps;
      const sz = dz / steps;
      if (!this.contains(x, z) || this.contains(x + sx, z + sz)) {
        x += sx;
        z += sz;
      } else if (this.contains(x + sx, z)) {
        x += sx;
      } else if (this.contains(x, z + sz)) {
        z += sz;
      }
    }
    const floor = this.floorAt(x, z);
    position.set(x, THREE.MathUtils.clamp(target.y, floor + low, floor + high), z);
  }

  /** The allowed point nearest to (x, z), for jumps from the minimap. */
  nearest(x: number, z: number): { x: number; z: number } {
    if (this.contains(x, z)) return { x, z };

    const size = this.cellSize;
    const col = Math.floor((x - this.info.x[0]) / size);
    const row = Math.floor((z - this.info.z[0]) / size);
    let best = { x, z };
    let bestDistance = Infinity;
    for (let r = 0; r < this.info.height; r++) {
      for (let c = 0; c < this.info.width; c++) {
        if (!this.cells[r * this.info.width + c]) continue;
        const distance = (r - row) ** 2 + (c - col) ** 2;
        if (distance < bestDistance) {
          bestDistance = distance;
          best = { x: this.info.x[0] + (c + 0.5) * size, z: this.info.z[0] + (r + 0.5) * size };
        }
      }
    }
    return best;
  }
}
