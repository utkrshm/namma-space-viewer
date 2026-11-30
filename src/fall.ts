// Leaving the map: when free fly carries the camera off the scanned floor (past an open end of
// the mesh, or where the splat runs out), the camera falls, the view fades to black, and it
// comes back standing in the middle of the map while the splat rebuilds around it with the
// opening wave (src/meshview/intro.ts). After captures.studio.
//
// "Off the map": outside the building outline (walkable.png, inside the outer walls), or no
// walkable grid cell within OUT_M of the camera's floor point (the nav kit's grid), or, for a
// scene with neither, outside the splat's bounds in x and z.
// Space: viewer space (three.js, y up, lengths in camera heights; the kit gives units per metre).

import * as THREE from "three";
import type { FlyControls } from "./controls";
import type { SplatIntro } from "./meshview/intro";
import type { NavKit } from "./nav/kit/navkit.js";
import type { Viewer } from "./viewer";
import { reducedMotion } from "./motion";

/** Metres from the nearest walkable cell beyond which the camera has left the map. */
const OUT_M = 1.2;
/** Seconds the camera must stay off the map before it falls (no flicker at an edge). */
const DWELL_S = 0.25;
/** Seconds of falling before the camera comes back. */
const FALL_S = 1.1;
const GRAVITY_M = 9.8;
/** The view tips down to this pitch while falling. */
const FALL_PITCH = THREE.MathUtils.degToRad(-55);
/** Viewer units per metre when the scene has no kit (one camera height is about 1.5 m). */
const DEFAULT_UNITS_PER_METRE = 1 / 1.5;

export interface FallHost {
  viewer: Viewer;
  controls: FlyControls;
  intro: SplatIntro;
  /** The scene's nav kit (walkable grid), or null. */
  kit(): NavKit | null;
  /** The building outline (inside the outer walls), or null when the scene has none. */
  outline(): { contains(x: number, z: number): boolean } | null;
  /** The splat's viewer-space bounds, or null before a scene is loaded. */
  bounds(): { min: number[]; max: number[] } | null;
  /** False while something else moves the camera (the path, a walk, a fly-to, the wave). */
  canFall(): boolean;
}

export class OutOfMapFall {
  private readonly veil = document.createElement("div");
  private outside = 0;
  private falling: { time: number; speed: number; eye: number; pitch: number } | null = null;

  constructor(readonly host: FallHost) {
    this.veil.className = "fall-veil";
    this.veil.setAttribute("aria-hidden", "true");
    host.viewer.canvas.after(this.veil);
  }

  /** True while the camera is falling. */
  get active(): boolean {
    return this.falling !== null;
  }

  /** A new scene: forget any fall in progress. */
  cancel(): void {
    this.outside = 0;
    if (this.falling) {
      this.falling = null;
      this.host.controls.enabled = true;
    }
    this.veil.classList.remove("shown");
  }

  /** Once per frame, `deltaTime` in seconds. */
  update(deltaTime: number): void {
    if (this.falling) {
      this.fall(Math.min(deltaTime, 0.1));
      return;
    }
    if (!this.host.canFall() || !this.offMap(this.host.viewer.camera.position)) {
      this.outside = 0;
      return;
    }
    this.outside += deltaTime;
    if (this.outside >= DWELL_S) this.start();
  }

  private start(): void {
    const camera = this.host.viewer.camera;
    const euler = new THREE.Euler().setFromQuaternion(camera.quaternion, "YXZ");
    this.falling = { time: 0, speed: 0, eye: camera.position.y, pitch: euler.x };
    this.host.controls.setLooking(false);
    this.host.controls.enabled = false;
    // Reduced motion: no drop, tilt or rebuild wave; straight back to the middle of the map.
    if (reducedMotion()) {
      this.respawn(this.falling.eye);
      return;
    }
    this.veil.classList.add("shown");
  }

  private fall(deltaTime: number): void {
    const state = this.falling!;
    const camera = this.host.viewer.camera;
    state.time += deltaTime;
    state.speed += GRAVITY_M * this.unitsPerMetre() * deltaTime;
    camera.position.y -= state.speed * deltaTime;
    // Tip the view down as the camera drops, keeping the heading.
    const euler = new THREE.Euler().setFromQuaternion(camera.quaternion, "YXZ");
    const share = Math.min(1, state.time / FALL_S);
    euler.x = THREE.MathUtils.lerp(state.pitch, FALL_PITCH, share * share);
    camera.quaternion.setFromEuler(euler);
    if (state.time >= FALL_S) this.respawn(state.eye);
  }

  /** Stand in the middle of the map, level, and rebuild the splat around the camera. */
  private respawn(eye: number): void {
    const camera = this.host.viewer.camera;
    const spot = this.middle();
    camera.position.set(spot.x, THREE.MathUtils.clamp(eye, 0.5, 1.4), spot.z);
    const euler = new THREE.Euler().setFromQuaternion(camera.quaternion, "YXZ");
    camera.quaternion.setFromEuler(new THREE.Euler(0, euler.y, 0, "YXZ"));
    this.falling = null;
    this.outside = 0;
    this.host.controls.enabled = true;
    this.host.controls.syncFromCamera();
    const bounds = this.host.bounds();
    if (bounds) this.host.intro.start(camera.position, bounds, this.unitsPerMetre());
    this.veil.classList.remove("shown");
  }

  private offMap(position: THREE.Vector3): boolean {
    const outline = this.host.outline();
    if (outline && !outline.contains(position.x, position.z)) return true;
    const kit = this.host.kit();
    if (kit) return !kit.nearestWalkable(kit.floorFromViewerPoint([position.x, position.y, position.z]), OUT_M);
    const bounds = this.host.bounds();
    if (!bounds) return false;
    return position.x < bounds.min[0] || position.x > bounds.max[0] || position.z < bounds.min[2] || position.z > bounds.max[2];
  }

  /**
   * The middle of the map (x and z, viewer space): the walkable cell nearest the centre of all
   * walkable cells. Without a kit, the allowed point nearest the centre of the splat's bounds.
   */
  private middle(): { x: number; z: number } {
    const kit = this.host.kit();
    if (!kit) {
      const bounds = this.host.bounds();
      const centre = bounds ? { x: (bounds.min[0] + bounds.max[0]) / 2, z: (bounds.min[2] + bounds.max[2]) / 2 } : { x: 0, z: 0 };
      return this.host.controls.area?.nearest(centre.x, centre.z) ?? centre;
    }
    const grid = kit.grid;
    let sx = 0;
    let sy = 0;
    let count = 0;
    for (let iy = 0; iy < grid.ny; iy++)
      for (let ix = 0; ix < grid.nx; ix++)
        if (grid.walk[iy * grid.nx + ix]) {
          sx += ix + 0.5;
          sy += iy + 0.5;
          count++;
        }
    if (!count) return { x: this.host.viewer.camera.position.x, z: this.host.viewer.camera.position.z };
    const centre: [number, number] = [grid.origin_xy[0] + (sx / count) * grid.cell, grid.origin_xy[1] + (sy / count) * grid.cell];
    // The limit spans the whole grid: null would mean the grid's short snap limit.
    const near = kit.nearestWalkable(centre, (grid.nx + grid.ny) * grid.cell)!;
    const point = kit.floorToViewer([near.xy[0], near.xy[1], 0]);
    return { x: point[0], z: point[2] };
  }

  private unitsPerMetre(): number {
    return this.host.kit()?.viewerUnitsPerMetre ?? DEFAULT_UNITS_PER_METRE;
  }
}
