// Eased camera move to a viewpoint (the fly-to transition used by search and the POI card).

import * as THREE from "three";
import { reducedMotion } from "../motion";

const DURATION_S = 0.9;

export interface Viewpoint {
  /** Viewer space. */
  position: [number, number, number];
  /** Viewer yaw and pitch, radians (FlyControls convention). */
  yaw: number;
  pitch: number;
}

export class CameraFlight {
  private from = { position: new THREE.Vector3(), quaternion: new THREE.Quaternion() };
  private to = { position: new THREE.Vector3(), quaternion: new THREE.Quaternion() };
  private elapsed = 0;
  private running = false;

  constructor(
    private readonly camera: THREE.PerspectiveCamera,
    /** Called when a flight ends, so the controls can take the new orientation. */
    private readonly onDone: () => void,
  ) {}

  get active(): boolean {
    return this.running;
  }

  start(target: Viewpoint): void {
    this.from.position.copy(this.camera.position);
    this.from.quaternion.copy(this.camera.quaternion);
    this.to.position.set(...target.position);
    this.to.quaternion.setFromEuler(new THREE.Euler(target.pitch, target.yaw, 0, "YXZ"));
    // Reduced motion: arrive on the next frame instead of gliding.
    this.elapsed = reducedMotion() ? DURATION_S : 0;
    this.running = true;
  }

  cancel(): void {
    this.running = false;
  }

  /** Advance by `deltaTime` seconds; call once per frame. */
  update(deltaTime: number): void {
    if (!this.running) return;

    this.elapsed += deltaTime;
    const t = Math.min(this.elapsed / DURATION_S, 1);
    const eased = t * t * (3 - 2 * t);
    this.camera.position.lerpVectors(this.from.position, this.to.position, eased);
    this.camera.quaternion.slerpQuaternions(this.from.quaternion, this.to.quaternion, eased);

    if (t >= 1) {
      this.running = false;
      this.onDone();
    }
  }
}
