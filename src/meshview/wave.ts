// Radius of the splat/mesh reveal wave. Pure logic (no three.js) so it can be tested in Node.
//
// Units: the radius is in viewer units. It grows linearly from 0 to `maxRadius` over
// `duration` seconds when the mesh is switched on, and shrinks back linearly when it is
// switched off. Reversing in the middle continues from the current radius.

export const WAVE_DURATION_S = 1.5;
/** Soft edge half-width w and glow width sigma, in metres (viewer units = metres x unitsPerMetre). */
export const EDGE_WIDTH_M = 0.3;
export const GLOW_SIGMA_M = 0.15;

export class Wave {
  private progress = 0;
  private direction: 1 | -1 = 1;
  private running = false;

  readonly maxRadius: number;
  readonly duration: number;

  constructor(maxRadius: number, duration = WAVE_DURATION_S) {
    this.maxRadius = maxRadius;
    this.duration = duration;
  }

  /** Current radius, viewer units: progress x maxRadius. */
  get radius(): number {
    return this.progress * this.maxRadius;
  }

  get active(): boolean {
    return this.running;
  }

  /** True when the wave has passed the whole scene (only the mesh remains). */
  get covered(): boolean {
    return this.progress >= 1;
  }

  /** True when no part of the scene is meshed (only the splat remains). */
  get empty(): boolean {
    return this.progress <= 0;
  }

  /** Switch on (expand) or off (contract). The wave continues from its current radius. */
  setOn(on: boolean): void {
    const direction = on ? 1 : -1;
    this.direction = direction;
    this.running = on ? this.progress < 1 : this.progress > 0;
  }

  /** Jump to a progress between 0 and 1 and stop (for browser checks). */
  setProgress(progress: number): void {
    this.progress = Math.min(1, Math.max(0, progress));
    this.running = false;
  }

  /** Advance by `deltaTime` seconds and return the new radius. */
  step(deltaTime: number): number {
    if (!this.running) return this.radius;
    this.progress += (this.direction * deltaTime) / this.duration;
    if (this.progress >= 1 || this.progress <= 0) {
      this.progress = Math.min(1, Math.max(0, this.progress));
      this.running = false;
    }
    return this.radius;
  }
}

/** Largest distance from `origin` to a corner of the box, plus `margin`: the radius that covers the scene. */
export function coveringRadius(origin: number[], min: number[], max: number[], margin: number): number {
  let far = 0;
  for (const x of [min[0], max[0]])
    for (const y of [min[1], max[1]])
      for (const z of [min[2], max[2]]) far = Math.max(far, Math.hypot(x - origin[0], y - origin[1], z - origin[2]));
  return far + margin;
}

/** Mesh share of a point at distance `d` from the origin: 1 - smoothstep(r - w, r + w, d). */
export function meshShare(d: number, radius: number, edge: number): number {
  const t = Math.min(1, Math.max(0, (d - (radius - edge)) / (2 * edge)));
  return 1 - t * t * (3 - 2 * t);
}
