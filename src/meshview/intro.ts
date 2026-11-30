// The opening wave: when a scene has loaded, the splat appears from the camera outwards, as a
// sphere that grows until it covers the scene, with a thin glowing edge (after captures.studio).
// It is the mesh view's wave (wave.ts) run the other way: inside the sphere the splat is shown,
// outside it is not drawn yet.
//
// Space: viewer space (three.js, y up, lengths in camera heights). Aholo renderer only; with
// `?renderer=spark` the splat simply appears.

import * as THREE from "three";
import type { Viewer } from "../viewer";
import { coveringRadius } from "./wave.ts";

/** Seconds for the sphere to cover the scene. */
const DURATION_S = 2.2;
/** Soft edge half-width and glow width, viewer units (about 1.5 m per unit). */
const EDGE = 0.18;
const SIGMA = 0.05;
const GLOW = new THREE.Color("#6ee7d8");

export class SplatIntro {
  private readonly centre = new THREE.Vector3();
  private maxRadius = 0;
  private time = 0;
  private running = false;

  constructor(private readonly viewer: Viewer) {}

  get active(): boolean {
    return this.running;
  }

  /** Hide the splat and start the wave at `centre` (the camera); `bounds` size it. */
  start(centre: THREE.Vector3, bounds: { min: number[]; max: number[] }): void {
    const aholo = this.viewer.aholo;
    if (!aholo?.loaded) return;
    this.centre.copy(centre);
    this.maxRadius = coveringRadius(centre.toArray(), bounds.min, bounds.max, 2 * EDGE);
    this.time = 0;
    this.running = true;
    this.overlay(true);
    this.apply(0);
  }

  /** Hold the wave at a progress in 0..1 (for the browser checks). */
  hold(progress: number): void {
    this.running = false;
    this.overlay(true);
    this.apply(progress);
  }

  /** Stop and show the whole splat (a new scene, or the wave is done). */
  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.overlay(false);
    this.viewer.aholo?.setIntro(null);
  }

  /** Labels, outlines and the route wait until the splat is there (CSS fades them back in). */
  private overlay(hidden: boolean): void {
    this.viewer.canvas.classList.toggle("intro-hidden", hidden);
  }

  /** Once per frame, `deltaTime` in seconds. */
  update(deltaTime: number): void {
    if (!this.running) return;
    // A long frame (the first after loading, a busy GPU) must not skip the wave.
    this.time += Math.min(deltaTime, 1 / 10);
    const t = Math.min(1, this.time / DURATION_S);
    if (t >= 1) {
      this.stop();
      return;
    }
    // Ease out: quick near the camera, where the eye looks first, then slowing to the far walls.
    this.apply(1 - Math.pow(1 - t, 3));
  }

  private apply(progress: number): void {
    this.viewer.aholo?.setIntro({ centre: this.centre, radius: progress * this.maxRadius, edge: EDGE, sigma: SIGMA, glow: GLOW });
  }
}
