// The goal of a route to a POI: a standing point from which the POI is in view.
//
// A route ends at the first walkable point where all of these hold (camera at `cameraHeightM`
// above the floor, the POI centre as the target):
//   (a) distance: the camera is 1.0 to 3.0 m from the POI centre (3D);
//   (b) sight: no mesh triangle lies between the camera and the POI centre, except the POI's own
//       surfaces (triangles whose centroid is inside the POI's box, grown by a few cm);
//   (c) field of view: the POI centre is within +-30 degrees of the heading the camera walks in
//       when it stops (a 60 degree horizontal field of view), so it is in view without turning.
// The walk then turns to face the POI (`finalView`): that is the final view, and it is not a
// condition on the stop point.
//
// Frames: floor frame, metres, z up, floor at z = 0; the mesh and the POIs are in the same frame.
// Headings are floor-frame angles in radians (0 = +x, counter-clockwise).

import { SightIndex, type TargetTest, type Vec3 } from "./sight.ts";

export interface ViewTarget {
  id: string;
  /** POI centre, floor frame, metres. */
  centre: Vec3;
  /** The POI's oriented box, when known: its own surfaces are not blockers. */
  box: { centre: Vec3; size: Vec3; yawRad: number } | null;
}

export interface ViewRules {
  cameraHeightM: number;
  minDistanceM: number;
  maxDistanceM: number;
  halfFovRad: number;
  /** Surfaces this far outside the POI box still count as the POI's own (metres). */
  boxMarginM: number;
  /** Radius of the target's own surfaces when there is no box (metres). */
  centreRadiusM: number;
  /** Margin around the POI that the clearance report leaves out, metres (the POI's own body and its edges). */
  reportMarginM: number;
}

const DEG = Math.PI / 180;

export const VIEW_RULES: ViewRules = {
  cameraHeightM: 1.5,
  minDistanceM: 1.0,
  maxDistanceM: 3.0,
  halfFovRad: 30 * DEG,
  boxMarginM: 0.05,
  centreRadiusM: 0.3,
  reportMarginM: 0.15,
};

export interface ViewCheck {
  ok: boolean;
  /** Camera to POI centre, 3D, metres. */
  distanceM: number;
  /** Horizontal heading from the stop to the POI centre (radians). */
  bearingRad: number;
  /** Angle between the walking heading at the stop and the bearing (radians). */
  offsetRad: number;
  /** True when no non-target triangle lies on the sight line. */
  sightClear: boolean;
  /** The conditions that failed: a subset of "distance", "fov", "sight". */
  failed: Array<"distance" | "fov" | "sight">;
}

const wrap = (angle: number): number => ((angle + 3 * Math.PI) % (2 * Math.PI)) - Math.PI;

/**
 * Fraction t in [0, 1] along the segment a -> b at which it first reaches the POI (its box grown
 * by `marginM`, or a sphere of `radiusM` round the centre when there is no box); 1 when it does not.
 */
function entryFraction(a: Vec3, b: Vec3, target: ViewTarget, marginM: number, radiusM: number): number {
  const d: Vec3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  if (!target.box) {
    const f: Vec3 = [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    const A = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
    const B = 2 * (f[0] * d[0] + f[1] * d[1] + f[2] * d[2]);
    const C = f[0] * f[0] + f[1] * f[1] + f[2] * f[2] - (radiusM * radiusM);
    const disc = B * B - 4 * A * C;
    if (disc < 0 || A === 0) return 1;
    const t = (-B - Math.sqrt(disc)) / (2 * A);
    return t <= 0 ? 0 : t >= 1 ? 1 : t;
  }
  const { centre, size, yawRad } = target.box;
  const c = Math.cos(yawRad), s = Math.sin(yawRad);
  const local = (p: Vec3): Vec3 => {
    const x = p[0] - centre[0], y = p[1] - centre[1];
    return [x * c + y * s, -x * s + y * c, p[2] - centre[2]];
  };
  const p0 = local(a), p1 = local(b);
  const dir: Vec3 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
  const half: Vec3 = [size[0] / 2 + marginM, size[1] / 2 + marginM, size[2] / 2 + marginM];
  let t0 = 0, t1 = 1;
  for (let k = 0; k < 3; k++) {
    if (Math.abs(dir[k]) < 1e-12) {
      if (Math.abs(p0[k]) > half[k]) return 1;
      continue;
    }
    let ta = (-half[k] - p0[k]) / dir[k];
    let tb = (half[k] - p0[k]) / dir[k];
    if (ta > tb) [ta, tb] = [tb, ta];
    t0 = Math.max(t0, ta);
    t1 = Math.min(t1, tb);
    if (t0 > t1) return 1;
  }
  return t0;
}

/** Whether a point lies inside the POI's oriented box, grown by `marginM`. */
function insideBox(p: Vec3, box: NonNullable<ViewTarget["box"]>, marginM: number): boolean {
  const dx = p[0] - box.centre[0], dy = p[1] - box.centre[1], dz = p[2] - box.centre[2];
  const c = Math.cos(box.yawRad), s = Math.sin(box.yawRad);
  const along = dx * c + dy * s, across = -dx * s + dy * c;
  return (
    Math.abs(along) <= box.size[0] / 2 + marginM &&
    Math.abs(across) <= box.size[1] / 2 + marginM &&
    Math.abs(dz) <= box.size[2] / 2 + marginM
  );
}

/** The target's own surfaces: triangles whose centroid is in the POI box (or near its centre). */
export function targetSurface(target: ViewTarget, rules: ViewRules = VIEW_RULES): TargetTest {
  if (target.box) {
    const box = target.box;
    return (centroid) => insideBox(centroid, box, rules.boxMarginM);
  }
  const [cx, cy, cz] = target.centre;
  return (centroid) => Math.hypot(centroid[0] - cx, centroid[1] - cy, centroid[2] - cz) <= rules.centreRadiusM;
}

/**
 * The goal test of a POI route. Holds the sight index and the POI; caches the sight test per
 * standing cell, because the route search asks about the same cells many times.
 */
export class ViewGoal {
  readonly sight: SightIndex;
  readonly target: ViewTarget;
  readonly rules: ViewRules;
  private readonly sightCache = new Map<number, boolean>();
  private readonly isTarget: TargetTest;

  constructor(sight: SightIndex, target: ViewTarget, rules: ViewRules = VIEW_RULES) {
    this.sight = sight;
    this.target = target;
    this.rules = rules;
    this.isTarget = targetSurface(target, rules);
  }

  /** Camera position for a standing point (floor xy, metres). */
  cameraAt(stand: [number, number]): Vec3 {
    return [stand[0], stand[1], this.rules.cameraHeightM];
  }

  /** Checks (a), (b) and (c) for a standing point and the heading the camera walks in there. */
  check(stand: [number, number], approachRad: number): ViewCheck {
    const camera = this.cameraAt(stand);
    const [tx, ty, tz] = this.target.centre;
    const dx = tx - stand[0], dy = ty - stand[1], dz = tz - camera[2];
    const distanceM = Math.hypot(dx, dy, dz);
    const bearingRad = Math.atan2(dy, dx);
    const offsetRad = Math.abs(wrap(bearingRad - approachRad));
    const failed: ViewCheck["failed"] = [];

    if (distanceM < this.rules.minDistanceM || distanceM > this.rules.maxDistanceM) failed.push("distance");
    if (offsetRad > this.rules.halfFovRad) failed.push("fov");
    // The sight test is the costly one, so it runs last and only for points that pass the rest.
    let sightClear = false;
    if (failed.length === 0) {
      sightClear = this.sightClearFrom(stand, camera);
      if (!sightClear) failed.push("sight");
    }
    return { ok: failed.length === 0, distanceM, bearingRad, offsetRad, sightClear, failed };
  }

  /** The goal predicate: true when the point meets (a), (b) and (c). */
  accepts(stand: [number, number], approachRad: number): boolean {
    return this.check(stand, approachRad).ok;
  }

  /**
   * Clearance of the open sight line, metres: the closest non-target surface to the part of the
   * sight line from the camera up to the POI (the POI and its immediate edges, `reportMarginM`,
   * are left out). For reporting; the goal test uses the stricter `check`.
   */
  clearanceFrom(stand: [number, number]): number {
    const camera = this.cameraAt(stand);
    const centre = this.target.centre;
    const m = this.rules.reportMarginM;
    const t = entryFraction(camera, centre, this.target, m, this.rules.centreRadiusM + m);
    const end: Vec3 = [
      camera[0] + (centre[0] - camera[0]) * t,
      camera[1] + (centre[1] - camera[1]) * t,
      camera[2] + (centre[2] - camera[2]) * t,
    ];
    const reportTarget = targetSurface(this.target, { ...this.rules, boxMarginM: m, centreRadiusM: this.rules.centreRadiusM + m });
    return this.sight.clearance(camera, end, reportTarget);
  }

  /**
   * The final view at a stop: heading (floor frame, radians) and pitch (radians, negative looks
   * down) that face the POI centre from the camera position.
   */
  finalView(stand: [number, number]): { headingRad: number; pitchRad: number } {
    const camera = this.cameraAt(stand);
    const [tx, ty, tz] = this.target.centre;
    const horizontal = Math.hypot(tx - stand[0], ty - stand[1]);
    return { headingRad: Math.atan2(ty - stand[1], tx - stand[0]), pitchRad: Math.atan2(tz - camera[2], horizontal) };
  }

  private sightClearFrom(stand: [number, number], camera: Vec3): boolean {
    const key = Math.round(stand[0] * 1000) * 1e7 + Math.round(stand[1] * 1000);
    const cached = this.sightCache.get(key);
    if (cached !== undefined) return cached;
    const clear = this.sight.firstBlocker(camera, this.target.centre, this.isTarget) === null;
    this.sightCache.set(key, clear);
    return clear;
  }
}
