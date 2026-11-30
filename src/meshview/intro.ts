// The opening wave: when a scene has loaded, the splat appears from the camera outwards, as a
// sphere that grows until it covers the scene, with a glowing edge (after captures.studio).
// It is the mesh view's wave (wave.ts, reveal.ts) run the other way: inside the sphere the splat
// is shown, outside it is not drawn yet. The edge has the mesh transition's look: the same teal
// (#6ee7d8) added at 1.5x, the same widths (EDGE_WIDTH_M, GLOW_SIGMA_M).
//
// Space: viewer space (three.js, y up, lengths in camera heights).

import * as THREE from "three";
import type { Viewer } from "../viewer";
import { reducedMotion } from "../motion";
import { coveringRadius, EDGE_WIDTH_M, GLOW_SIGMA_M } from "./wave.ts";

/** Seconds for the sphere to cover the scene. */
const DURATION_S = 3.2;
/** Viewer units per metre when the scene's kit is not loaded yet (one camera height is about 1.5 m). */
const DEFAULT_UNITS_PER_METRE = 1 / 1.5;
/** The mesh transition's glow colour (src/meshview/reveal.ts). */
const GLOW = new THREE.Color("#6ee7d8");

export class SplatIntro {
  private readonly centre = new THREE.Vector3();
  private maxRadius = 0;
  private edge = EDGE_WIDTH_M * DEFAULT_UNITS_PER_METRE;
  private sigma = GLOW_SIGMA_M * DEFAULT_UNITS_PER_METRE;
  private time = 0;
  private running = false;
  /** Started but held at radius 0 until `release` (the loading screen is still fading). */
  waiting = false;

  constructor(private readonly viewer: Viewer) {}

  get active(): boolean {
    return this.running;
  }

  /** Hide the splat and start the wave at `centre` (the camera); `bounds` size it. */
  start(centre: THREE.Vector3, bounds: { min: number[]; max: number[] }, unitsPerMetre = DEFAULT_UNITS_PER_METRE, options: { wait?: boolean } = {}): void {
    // Reduced motion: no wave, the splat simply appears (the loading screen fades over it).
    if (!this.viewer.aholo.loaded || reducedMotion()) return;
    this.centre.copy(centre);
    this.edge = EDGE_WIDTH_M * unitsPerMetre;
    this.sigma = GLOW_SIGMA_M * unitsPerMetre;
    this.maxRadius = coveringRadius(centre.toArray(), bounds.min, bounds.max, this.edge + 3 * this.sigma);
    this.time = 0;
    this.running = true;
    this.waiting = options.wait ?? false;
    this.overlay(true);
    this.apply(0);
  }

  /** Let a wave started with `wait` grow. */
  release(): void {
    this.waiting = false;
  }

  /** Hold the wave at a progress in 0..1 (for the browser checks). */
  hold(progress: number): void {
    this.running = false;
    this.overlay(true);
    this.apply(progress);
  }

  /** Stop and show the whole splat (a new scene, or the wave is done). */
  stop(): void {
    // Also after hold(), which leaves the rule on without running.
    this.running = false;
    this.overlay(false);
    this.viewer.aholo.setIntro(null);
  }

  /** Labels, outlines and the route wait until the splat is there (CSS fades them back in). */
  private overlay(hidden: boolean): void {
    this.viewer.canvas.classList.toggle("intro-hidden", hidden);
  }

  /** Once per frame, `deltaTime` in seconds. */
  update(deltaTime: number): void {
    if (!this.running || this.waiting) return;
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
    this.viewer.aholo.setIntro({ centre: this.centre, radius: progress * this.maxRadius, edge: this.edge, sigma: this.sigma, glow: GLOW });
  }
}
