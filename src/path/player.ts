// Follow-path mode: the camera plays back the capture camera's path in the full view (no
// capture frame or field-of-view change), at the capture's own speed.
//
// States: off -> on (C). While on, the camera is "attached" to the path and plays or is paused.
// Any free-fly input (drag, keys, wheel, joystick) detaches it and pauses, as captures.studio
// pauses its tour on input; Play (Space) eases the camera back onto the path and continues.
// Left / right arrows while playing jump to the previous / next stop (src/path/stops.ts) with
// an eased camera move, and playing continues.
//
// Frames: the track and the camera are in viewer space; times are capture seconds.

import * as THREE from "three";
import type { CaptureTrack } from "../capture-track";
import { nextStop, previousStop, stopIndexAt, type Stop } from "./stops";

/** Length of the eased move onto the path (enter, resume, jump), seconds. */
const TRANSITION_S = 0.8;

export class PathPlayer {
  /** Called when the state changes (for the bar). */
  onChange: () => void = () => {};

  private track: CaptureTrack | null = null;
  private stopList: Stop[] = [];
  private time = 0;
  private on = false;
  private attached = false;
  private running = false;
  private transition: { from: THREE.Vector3; fromQ: THREE.Quaternion; elapsed: number } | null = null;

  constructor(private readonly camera: THREE.PerspectiveCamera) {}

  get active(): boolean {
    return this.on;
  }

  get playing(): boolean {
    return this.running;
  }

  get isAttached(): boolean {
    return this.attached;
  }

  get t(): number {
    return this.time;
  }

  get start(): number {
    return this.track?.poses[0]?.t ?? 0;
  }

  get end(): number {
    const poses = this.track?.poses;
    return poses?.length ? poses[poses.length - 1].t : 0;
  }

  get stops(): Stop[] {
    return this.stopList;
  }

  get stopIndex(): number {
    return this.stopList.length ? stopIndexAt(this.stopList, this.time) : -1;
  }

  /** A new scene: the track, its stops and the time to start from. Turns the mode off. */
  setTrack(track: CaptureTrack | null, stops: Stop[], startT: number): void {
    this.track = track;
    this.stopList = stops;
    this.time = startT;
    this.on = this.attached = this.running = false;
    this.transition = null;
    this.onChange();
  }

  setStops(stops: Stop[]): void {
    this.stopList = stops;
    this.onChange();
  }

  /** Turn the mode on and start playing from the current time. */
  enter(): void {
    if (!this.track) return;
    this.on = true;
    this.play();
  }

  /** Turn the mode off; the camera stays where it is. */
  exit(): void {
    this.on = this.attached = this.running = false;
    this.transition = null;
    this.onChange();
  }

  play(): void {
    if (!this.track) return;
    if (!this.on) this.on = true;
    if (this.time >= this.end - 1e-3) this.time = this.start;
    if (!this.attached) this.attach();
    this.running = true;
    this.onChange();
  }

  pause(): void {
    this.running = false;
    this.onChange();
  }

  toggle(): void {
    if (this.running) this.pause();
    else this.play();
  }

  /** The user took the camera: stay in the mode, paused, off the path. */
  detach(): void {
    if (!this.attached && !this.running) return;
    this.attached = this.running = false;
    this.transition = null;
    this.onChange();
  }

  /** Jump to a capture time with an eased move; playing continues if it was playing. */
  seek(t: number): void {
    if (!this.track) return;
    this.time = THREE.MathUtils.clamp(t, this.start, this.end);
    this.attach();
    this.onChange();
  }

  next(): void {
    const t = nextStop(this.stopList, this.time);
    if (t !== null) this.seek(t);
  }

  previous(): void {
    if (this.stopList.length) this.seek(previousStop(this.stopList, this.time));
  }

  /** Once per frame. Returns true when it placed the camera. */
  update(deltaTime: number): boolean {
    if (!this.on || !this.track) return false;
    if (this.running) {
      this.time += deltaTime;
      if (this.time >= this.end) {
        this.time = this.end;
        this.running = false;
        this.onChange();
      }
    }
    if (!this.attached) return false;

    const sample = this.track.sample(this.time);
    if (this.transition) {
      this.transition.elapsed += deltaTime;
      const share = Math.min(this.transition.elapsed / TRANSITION_S, 1);
      const eased = share * share * (3 - 2 * share);
      this.camera.position.lerpVectors(this.transition.from, sample.position, eased);
      this.camera.quaternion.slerpQuaternions(this.transition.fromQ, sample.quaternion, eased);
      if (share >= 1) this.transition = null;
    } else {
      this.camera.position.copy(sample.position);
      this.camera.quaternion.copy(sample.quaternion);
    }
    return true;
  }

  private attach(): void {
    this.attached = true;
    this.transition = { from: this.camera.position.clone(), fromQ: this.camera.quaternion.clone(), elapsed: 0 };
  }
}
