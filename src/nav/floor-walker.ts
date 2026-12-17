// Guided walk: moves the viewer camera along a planned route at walking pace, turns it to face
// the way it goes, and ends by turning to look at the destination.
//
// Frames: the route and the walk are in the floor frame (metres); the camera lives in viewer
// space (y up, units = camera heights). `NavKit` converts both ways. Each step can be checked
// against the live movement boundary (`move`; the viewer's clamps the height to the mesh floor
// and ceiling, src/rooms/collision.ts).
//
// Height: the walk keeps the camera's height above the floor that it had when the walk began
// (camera y minus the floor under it: the local floor of a tiered scene, src/floor-height.ts, or
// the floor plane). On one floor plane the camera's height does not change at all; down a
// flight of stairs it follows the floor with the same offset.
//
// Phases: blend-in (the camera eases from wherever it is onto the walk on the floor plane and in
// heading, no snap; the height is not blended, it is the start's offset all along), walking
// (speed ramps up and down, heading follows the path with a turn-rate limit), and the final
// turn towards the destination object, then a short pause before `done`.

import * as THREE from "three";
import type { GridWalk, NavKit, Vec3 } from "./kit/navkit.js";
import { floorMetresAt } from "../floor-height.ts";
import { walkSpeedAt } from "./walk-splice.ts";

const BLEND_MIN_S = 0.6;
const BLEND_MAX_S = 2.0;
/** The blend-in moves at about walking speed, so a start far from the route takes longer. */
const BLEND_SPEED_MPS = 1.2;
const FINAL_TURN_S = 1.0;
/** Time constant of the camera's heading easing towards the walk's heading, seconds. */
const HEADING_EASE_S = 0.3;
const FINAL_PAUSE_S = 0.6;

export interface FinalView {
  yaw: number;
  pitch: number;
}

export interface WalkPose {
  position: THREE.Vector3;
  yaw: number;
  pitch: number;
}

const smooth = (x: number): number => x * x * (3 - 2 * x);

const wrap = (angle: number): number => ((angle + 3 * Math.PI) % (2 * Math.PI)) - Math.PI;

export class FloorWalker {
  /** Called once when the walk, the final turn and the pause are over. */
  onDone: () => void = () => {};
  /** Applies a movement step and returns false if the route is blocked. */
  move: (position: THREE.Vector3, target: THREE.Vector3) => boolean = (position, target) => {
    position.copy(target);
    return true;
  };
  onBlocked: () => void = () => this.stop();

  private walk: GridWalk | null = null;
  private kit: NavKit | null = null;
  private elapsed = 0;
  private start: WalkPose | null = null;
  private blendS = BLEND_MIN_S;
  private final: FinalView | null = null;
  private finished = false;
  /** The camera's eased heading while walking (viewer yaw), or null before the first frame. */
  private easedYaw: number | null = null;
  /** Camera height above the floor under it when the walk began, viewer units (kept all the way). */
  private heightOffset = 0;
  private readonly camera: THREE.PerspectiveCamera;

  constructor(camera: THREE.PerspectiveCamera) {
    this.camera = camera;
  }

  get active(): boolean {
    return this.walk !== null;
  }

  /** Distance walked along the route, metres. */
  get distanceM(): number {
    return this.walk ? this.walk.at(Math.min(this.elapsed, this.walk.duration_s)).s_m : 0;
  }

  get totalM(): number {
    return this.walk?.length_m ?? 0;
  }

  /** Seconds of walking left (excluding the final turn). */
  get remainingS(): number {
    return this.walk ? Math.max(this.walk.duration_s - this.elapsed, 0) : 0;
  }

  /** The camera's heading (viewer yaw, `FlyControls` convention) and pitch right now. */
  currentPose(): WalkPose {
    const euler = new THREE.Euler().setFromQuaternion(this.camera.quaternion, "YXZ");
    return { position: this.camera.position.clone(), yaw: euler.y, pitch: euler.x };
  }

  /**
   * Begin walking. `walk` is the floor-frame walk of a plan (made with the camera's current
   * heading as `startHeading`); `final` is the view to turn to at the end (null: keep facing
   * ahead).
   */
  begin(kit: NavKit, walk: GridWalk, final: FinalView | null): void {
    this.kit = kit;
    this.walk = walk;
    this.final = final;
    this.elapsed = 0;
    this.finished = false;
    this.start = this.currentPose();
    this.easedYaw = this.start.yaw;
    const p = this.start.position;
    this.heightOffset = p.y - this.floorYUnder(kit.viewerToFloor([p.x, p.y, p.z]));

    const first = this.poseAt(0);
    const distanceM = this.start.position.distanceTo(first.position) / Math.max(kit.viewerUnitsPerMetre, 1e-9);
    this.blendS = THREE.MathUtils.clamp(distanceM / BLEND_SPEED_MPS, BLEND_MIN_S, BLEND_MAX_S);
  }

  /** True while the camera still eases from where it was onto the walk. */
  get blending(): boolean {
    return this.walk !== null && this.elapsed < this.blendS;
  }

  /** The walk's speed right now, m/s (0 when not walking). */
  get speedMps(): number {
    return this.walk ? walkSpeedAt(this.walk, Math.min(this.elapsed, this.walk.duration_s)) : 0;
  }

  /**
   * Go on along a walk planned again part-way (src/nav/director.ts), without a stop: `walk` must
   * start where the camera is (src/nav/walk-splice.ts keeps its speed). The eased heading, the
   * final view and the height above the floor recorded when the walk began carry on. A blend-in still under way restarts from the current pose for what is
   * left of it, so the camera's pitch keeps easing; otherwise there is no blend.
   */
  splice(walk: GridWalk): void {
    if (!this.walk) return;
    const blendLeft = this.blendS - this.elapsed;
    this.walk = walk;
    this.elapsed = 0;
    this.finished = false;
    if (blendLeft > 0) {
      this.start = this.currentPose();
      this.blendS = blendLeft;
    } else this.blendS = 0;
  }

  /** Stop where the camera is (it keeps its pose). */
  stop(): void {
    this.walk = null;
    this.kit = null;
    this.start = null;
  }

  update(deltaTime: number): void {
    if (!this.walk || !this.start) return;
    this.elapsed += deltaTime;

    const walkTime = Math.min(this.elapsed, this.walk.duration_s);
    let pose = this.poseAt(walkTime);

    // Ease from the pose the camera had to the walk's pose while the walk is already moving: on
    // the floor plane and in heading. The height stays the start's offset above the floor under
    // the eased position.
    if (this.elapsed < this.blendS) {
      const share = smooth(this.elapsed / this.blendS);
      const position = this.start.position.clone().lerp(pose.position, share);
      position.y = this.floorYUnder(this.kit!.viewerToFloor([position.x, position.y, position.z])) + this.heightOffset;
      pose = {
        position,
        yaw: this.start.yaw + wrap(pose.yaw - this.start.yaw) * share,
        pitch: this.start.pitch + (pose.pitch - this.start.pitch) * share,
      };
    }

    // The heading eases into turns instead of following the path's heading frame by frame, so
    // the view swings round a corner smoothly (a first-order lag on top of the walk's turn-rate
    // limit). The final turn starts from the eased heading.
    if (this.easedYaw === null) this.easedYaw = pose.yaw;
    this.easedYaw += wrap(pose.yaw - this.easedYaw) * (1 - Math.exp(-deltaTime / HEADING_EASE_S));
    pose = { ...pose, yaw: this.easedYaw };

    // After the last metre, turn to face the destination, then pause.
    const turnTime = this.elapsed - this.walk.duration_s;
    if (this.final && turnTime > 0) {
      const share = smooth(Math.min(turnTime / FINAL_TURN_S, 1));
      pose = {
        position: pose.position,
        yaw: pose.yaw + wrap(this.final.yaw - pose.yaw) * share,
        pitch: pose.pitch + (this.final.pitch - pose.pitch) * share,
      };
    }

    if (!this.move(this.camera.position, pose.position)) {
      this.onBlocked();
      return;
    }
    this.camera.quaternion.setFromEuler(new THREE.Euler(pose.pitch, pose.yaw, 0, "YXZ"));

    const end = this.walk.duration_s + (this.final ? FINAL_TURN_S : 0) + FINAL_PAUSE_S;
    if (this.elapsed >= end && !this.finished) {
      this.finished = true;
      this.onDone();
    }
  }

  /** Camera pose of the walk at `t` seconds (viewer space, the start's height above the floor). */
  private poseAt(t: number): WalkPose {
    const kit = this.kit!;
    const state = this.walk!.at(t);
    // On the local floor when the bundle has floor heights (src/floor-height.ts), else the plane z = 0.
    const floor = kit.frames.floorToViewer([state.xy[0], state.xy[1], floorMetresAt(kit, state.xy[0], state.xy[1])]) as Vec3;
    return {
      position: new THREE.Vector3(floor[0], floor[1] + this.heightOffset, floor[2]),
      yaw: kit.yawFromHeading(state.heading),
      pitch: 0,
    };
  }

  /** Viewer y of the floor under a floor point (x, y metres; a third number is ignored). */
  private floorYUnder(xy: number[]): number {
    const kit = this.kit!;
    return kit.frames.floorToViewer([xy[0], xy[1], floorMetresAt(kit, xy[0], xy[1])])[1];
  }

}
