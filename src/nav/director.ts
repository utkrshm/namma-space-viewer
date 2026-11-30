// Moves the camera by itself: an eased fly-to and the guided walk along a route.
//
// While a move runs, FlyControls is disabled (it still reports input). Any movement key,
// mouse look or wheel turn cancels the move and hands the camera back; the camera keeps
// wherever it was.

import * as THREE from "three";
import type { FlyControls } from "../controls";
import type { Vec3, ViewerWalk } from "./kit/navkit.js";

const TURN_ARRIVE_S = 0.7; // time to face the POI after the walk ends
const MIN_FLY_S = 1.0;
const MAX_FLY_S = 2.0;
const FLY_METRES_PER_S = 12; // viewer units flown per extra second, up to MAX_FLY_S

export interface Pose {
  position: Vec3;
  yaw: number;
  pitch: number;
}

type Job =
  | { kind: "fly"; path: THREE.Vector3[]; lengths: number[]; from: Pose; to: Pose; duration: number; t: number; done: () => void }
  | { kind: "walk"; walk: ViewerWalk; t: number; paused: boolean; face: Pose | null; turn: { from: Pose; t: number } | null; hooks: WalkHooks };

export interface WalkHooks {
  /** Distance walked so far, metres, every frame. */
  onProgress(distanceM: number): void;
  /** The walk reached the end (not called when it is cancelled). */
  onArrive(): void;
}

const ease = (k: number) => k * k * (3 - 2 * k);

export class CameraDirector {
  private job: Job | null = null;
  /** Called when a move ends or is cancelled. */
  onIdle: () => void = () => {};

  constructor(
    private readonly camera: THREE.PerspectiveCamera,
    private readonly controls: FlyControls,
  ) {}

  get busy(): boolean {
    return this.job !== null;
  }

  get walking(): boolean {
    return this.job?.kind === "walk";
  }

  get paused(): boolean {
    return this.job?.kind === "walk" && this.job.paused;
  }

  /** Current pose of the camera. */
  pose(): Pose {
    const euler = new THREE.Euler().setFromQuaternion(this.camera.quaternion, "YXZ");
    return { position: this.camera.position.toArray() as Vec3, yaw: euler.y, pitch: euler.x };
  }

  /**
   * Fly to `to` along `path` (viewer-space points from the camera's position; a straight
   * line when empty). Eases in and out over 1 to 2 s, longer for longer paths.
   */
  flyTo(to: Pose, path: Vec3[] = [], done: () => void = () => {}): void {
    this.cancel(false);
    const from = this.pose();
    const points = [new THREE.Vector3(...from.position), ...path.map((p) => new THREE.Vector3(...p)), new THREE.Vector3(...to.position)];
    const lengths = [0];
    for (let i = 1; i < points.length; i++) lengths.push(lengths[i - 1] + points[i].distanceTo(points[i - 1]));

    // Path points are on the floor: give them heights that change evenly from start to end.
    const total = lengths[lengths.length - 1] || 1;
    points.forEach((point, i) => (point.y = from.position[1] + (to.position[1] - from.position[1]) * (lengths[i] / total)));

    const duration = THREE.MathUtils.clamp(MIN_FLY_S + lengths[lengths.length - 1] / FLY_METRES_PER_S, MIN_FLY_S, MAX_FLY_S);
    this.job = { kind: "fly", path: points, lengths, from, to, duration, t: 0, done };
    this.controls.enabled = false;
  }

  /**
   * Walk the camera along `walk` at eye height. `face` is the pose to turn to when it arrives
   * (the camera ends looking at the place).
   */
  startWalk(walk: ViewerWalk, face: Pose | null, hooks: WalkHooks): void {
    this.cancel(false);
    this.job = { kind: "walk", walk, t: 0, paused: false, face, turn: null, hooks };
    this.controls.enabled = false;
  }

  togglePause(): void {
    if (this.job?.kind === "walk") this.job.paused = !this.job.paused;
  }

  /** Stop and give the camera back to the user. */
  cancel(notify = true): void {
    if (!this.job) return;
    this.job = null;
    this.controls.enabled = true;
    this.controls.syncFromCamera();
    if (notify) this.onIdle();
  }

  /** Once per frame, before FlyControls.update. */
  update(deltaTime: number): void {
    const job = this.job;
    if (!job) return;

    if (job.kind === "fly") {
      job.t += deltaTime / job.duration;
      const k = Math.min(job.t, 1);
      const s = ease(k);
      this.place(pointAlong(job.path, job.lengths, s), blend(job.from, job.to, s));
      if (k >= 1) this.finish(job.done);
      return;
    }

    if (job.turn) {
      job.turn.t += deltaTime / TURN_ARRIVE_S;
      const k = Math.min(job.turn.t, 1);
      const pose = blend(job.turn.from, job.face!, ease(k));
      this.place(new THREE.Vector3(...pose.position), pose);
      if (k >= 1) this.finish(job.hooks.onArrive);
      return;
    }

    if (!job.paused) job.t += deltaTime;
    const state = job.walk.at(job.t);
    this.place(new THREE.Vector3(...state.position), { position: state.position, yaw: state.yaw, pitch: state.pitch });
    job.hooks.onProgress(state.s_m);
    if (state.done) {
      if (job.face) job.turn = { from: { position: state.position, yaw: state.yaw, pitch: state.pitch }, t: 0 };
      else this.finish(job.hooks.onArrive);
    }
  }

  private place(position: THREE.Vector3, pose: Pose): void {
    this.camera.position.copy(position);
    this.camera.quaternion.setFromEuler(new THREE.Euler(pose.pitch, pose.yaw, 0, "YXZ"));
  }

  private finish(callback: () => void): void {
    this.job = null;
    this.controls.enabled = true;
    this.controls.syncFromCamera();
    callback();
    this.onIdle();
  }
}

/** Point at fraction `s` of the polyline's length. */
function pointAlong(points: THREE.Vector3[], lengths: number[], s: number): THREE.Vector3 {
  const total = lengths[lengths.length - 1];
  if (total <= 1e-9) return points[points.length - 1].clone();
  const distance = s * total;
  let i = 1;
  while (i < lengths.length - 1 && lengths[i] < distance) i++;
  const span = lengths[i] - lengths[i - 1] || 1;
  return points[i - 1].clone().lerp(points[i], THREE.MathUtils.clamp((distance - lengths[i - 1]) / span, 0, 1));
}

/** Pose between `a` and `b`, turning by the shorter way round. The position is not used. */
function blend(a: Pose, b: Pose, s: number): Pose {
  const dYaw = THREE.MathUtils.euclideanModulo(b.yaw - a.yaw + Math.PI, 2 * Math.PI) - Math.PI;
  return {
    position: a.position.map((v, i) => v + (b.position[i] - v) * s) as Vec3,
    yaw: a.yaw + dYaw * s,
    pitch: a.pitch + (b.pitch - a.pitch) * s,
  };
}
