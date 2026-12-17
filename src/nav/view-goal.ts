// The goal of a route to a POI: a standing point in front of the POI, from which it is in view.
//
// A route ends at the first walkable point where all of these hold (camera at `cameraHeightM`
// above the floor, the POI centre as the target). Level 0 is the full rule; when no point meets
// it, the caller relaxes it level by level (`RELAXED`) and says which rule it gave up:
//   (r) room: the point lies inside the POI's room (its polygon from the bundle);
//   (f) front: for a POI with a box, the point is on the open side of its front face: of the two
//       long faces, the one whose outward side has more walkable floor inside the POI's room with
//       a clear sight line (`frontNormal`). The point is within +-30 degrees of that face's normal
//       and 1.0 to 2.0 m from the face. A POI without a box uses (a) instead;
//   (a) distance: 1.0 to 3.0 m from the POI centre (3D), for a POI without a box;
//   (b) sight: no mesh triangle lies between the camera and the POI centre, except the POI's own
//       surfaces (triangles whose centroid is inside the POI's box, grown by a few cm);
//   (c) field of view: the POI centre is within +-30 degrees of the heading the camera walks in
//       when it stops, so it is in view without turning.
// The walk then turns to face the POI (`finalView`), looking down by at most `maxDownPitchRad`.
//
// Frames: floor frame, metres, z up, floor at z = 0; the mesh and the POIs are in the same frame.
// Headings are floor-frame angles in radians (0 = +x, counter-clockwise).

import { SightIndex, type TargetTest, type Vec3 } from "./sight.ts";

type Vec2 = [number, number];

export interface ViewTarget {
  id: string;
  /** POI centre, floor frame, metres. */
  centre: Vec3;
  /** The POI's oriented box, when known: its own surfaces are not blockers. */
  box: { centre: Vec3; size: Vec3; yawRad: number } | null;
  /** Outline of the POI's room (floor polygon), when known. */
  room?: Vec2[] | null;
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
  /** Front-face rule (f): distance from the face, metres, and the largest angle from its normal. */
  faceMinM: number;
  faceMaxM: number;
  faceHalfAngleRad: number;
  /** Require the stop inside the POI's room (r). */
  sameRoom: boolean;
  /** Use the front-face rule (f) for POIs with a box. */
  frontFace: boolean;
  /** Require the POI within the field of view of the approach heading (c). */
  approachFov: boolean;
  /** The final view looks down by at most this much (radians). */
  maxDownPitchRad: number;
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
  faceMinM: 1.0,
  faceMaxM: 2.0,
  faceHalfAngleRad: 30 * DEG,
  sameRoom: true,
  frontFace: true,
  approachFov: true,
  maxDownPitchRad: 25 * DEG,
};

/**
 * The rule levels tried in order when no point meets the full rule, each with what it gives up.
 * The last level is the earlier rule (centre 1-3 m, sight, field of view dropped).
 */
export const RELAXED: { rules: ViewRules; relaxed: string }[] = [
  { rules: VIEW_RULES, relaxed: "none" },
  { rules: { ...VIEW_RULES, approachFov: false }, relaxed: "approach field of view" },
  { rules: { ...VIEW_RULES, approachFov: false, faceMinM: 0.8, faceMaxM: 2.5, faceHalfAngleRad: 60 * DEG }, relaxed: "approach field of view; front face widened to +-60 deg, 0.8-2.5 m" },
  { rules: { ...VIEW_RULES, approachFov: false, faceMinM: 0.4, faceMaxM: 2.5, faceHalfAngleRad: 60 * DEG }, relaxed: "approach field of view; front face widened to +-60 deg and 0.4-2.5 m (a narrow room, e.g. a galley kitchen)" },
  { rules: { ...VIEW_RULES, approachFov: false, frontFace: false }, relaxed: "approach field of view; front face (the front cannot be reached: centre 1-3 m, sight, same room)" },
  { rules: { ...VIEW_RULES, approachFov: false, faceMinM: 0.4, faceMaxM: 2.5, faceHalfAngleRad: 60 * DEG, sameRoom: false }, relaxed: "approach field of view; front face widened; same room" },
  { rules: { ...VIEW_RULES, approachFov: false, frontFace: false, sameRoom: false }, relaxed: "approach field of view; front face; same room (centre 1-3 m, sight only)" },
];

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
  /** The conditions that failed: a subset of "room", "front", "distance", "fov", "sight". */
  failed: Array<"room" | "front" | "distance" | "fov" | "sight">;
}

/** Point in polygon (even-odd). */
function insidePolygon(p: Vec2, polygon: Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i], [xj, yj] = polygon[j];
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** The box's two long faces: unit outward normal (floor plane) and the half thickness behind it. */
function longFaces(box: NonNullable<ViewTarget["box"]>): { normal: Vec2; halfDepth: number; halfLength: number }[] {
  const c = Math.cos(box.yawRad), s = Math.sin(box.yawRad);
  // size[0] runs along (c, s), size[1] across (-s, c); the long faces face across the short side.
  const alongLonger = box.size[0] >= box.size[1];
  const axis: Vec2 = alongLonger ? [-s, c] : [c, s];
  const halfDepth = (alongLonger ? box.size[1] : box.size[0]) / 2;
  const halfLength = (alongLonger ? box.size[0] : box.size[1]) / 2;
  const faces = [
    { normal: axis, halfDepth, halfLength },
    { normal: [-axis[0], -axis[1]] as Vec2, halfDepth, halfLength },
  ];
  // A nearly square box has no clear long side: all four faces are candidates.
  const ratio = Math.max(box.size[0], box.size[1]) / Math.max(Math.min(box.size[0], box.size[1]), 1e-6);
  if (ratio < 1.3) {
    const other: Vec2 = alongLonger ? [c, s] : [-s, c];
    faces.push({ normal: other, halfDepth: halfLength, halfLength: halfDepth }, { normal: [-other[0], -other[1]], halfDepth: halfLength, halfLength: halfDepth });
  }
  return faces;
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
  /** The front face (outward normal, half thickness) of a POI with a box, else null. */
  readonly front: { normal: Vec2; halfDepth: number } | null;

  /** `walkable` tells the front-face choice where the walker can stand (a floor point, metres). */
  constructor(sight: SightIndex, target: ViewTarget, rules: ViewRules = VIEW_RULES, walkable: ((xy: Vec2) => boolean) | null = null) {
    this.sight = sight;
    this.target = target;
    this.rules = rules;
    this.isTarget = targetSurface(target, rules);
    this.front = target.box ? this.frontNormal(walkable) : null;
  }

  /**
   * The front face: of the box's two long faces, the one whose outward side has more spots 1-2 m
   * out that are walkable, inside the POI's room, and see the POI centre. Ties go to the face
   * that points towards the room's middle.
   */
  private frontNormal(walkable: ((xy: Vec2) => boolean) | null): { normal: Vec2; halfDepth: number } {
    const faces = longFaces(this.target.box!);
    const [cx, cy] = [this.target.box!.centre[0], this.target.box!.centre[1]];
    const room = this.target.room ?? null;
    const middle: Vec2 | null = room && room.length ? [room.reduce((a, p) => a + p[0], 0) / room.length, room.reduce((a, p) => a + p[1], 0) / room.length] : null;
    let best = faces[0];
    let bestScore = -Infinity;
    for (const face of faces) {
      const [nx, ny] = face.normal;
      const tx = -ny, ty = nx; // along the face
      let score = 0;
      for (const out of [1.0, 1.25, 1.5, 1.75, 2.0]) {
        for (const along of [-0.5, 0, 0.5]) {
          const p: Vec2 = [cx + nx * (face.halfDepth + out) + tx * along * face.halfLength, cy + ny * (face.halfDepth + out) + ty * along * face.halfLength];
          if (walkable && !walkable(p)) continue;
          if (room && !insidePolygon(p, room)) continue;
          if (this.sightClearFrom(p, this.cameraAt(p))) score += 1;
        }
      }
      const toward = middle ? (middle[0] - cx) * nx + (middle[1] - cy) * ny : 0;
      const total = score + (toward > 0 ? 0.5 : 0);
      if (total > bestScore) [best, bestScore] = [face, total];
    }
    return { normal: best.normal, halfDepth: best.halfDepth };
  }

  /** Camera position for a standing point (floor xy, metres). */
  cameraAt(stand: [number, number]): Vec3 {
    return [stand[0], stand[1], this.rules.cameraHeightM];
  }

  /** Checks the rules of this goal's level for a standing point and the heading the camera walks in there. */
  check(stand: [number, number], approachRad: number): ViewCheck {
    const camera = this.cameraAt(stand);
    const [tx, ty, tz] = this.target.centre;
    const dx = tx - stand[0], dy = ty - stand[1], dz = tz - camera[2];
    const distanceM = Math.hypot(dx, dy, dz);
    const bearingRad = Math.atan2(dy, dx);
    const offsetRad = Math.abs(wrap(bearingRad - approachRad));
    const failed: ViewCheck["failed"] = [];
    const rules = this.rules;

    this.placeFails(stand, distanceM, failed);
    if (rules.approachFov && offsetRad > rules.halfFovRad) failed.push("fov");
    // The sight test is the costly one, so it runs last and only for points that pass the rest.
    let sightClear = false;
    if (failed.length === 0) {
      sightClear = this.sightClearFrom(stand, camera);
      if (!sightClear) failed.push("sight");
    }
    return { ok: failed.length === 0, distanceM, bearingRad, offsetRad, sightClear, failed };
  }

  /**
   * The rules of the standing point alone (room, front face or distance): pushes what fails.
   * `distanceM`: camera to POI centre.
   */
  private placeFails(stand: [number, number], distanceM: number, failed: ViewCheck["failed"]): void {
    if (!this.inRoom(stand)) failed.push("room");
    if (this.rules.frontFace && this.front && this.target.box) {
      if (!this.facesFront(stand)) failed.push("front");
    } else if (distanceM < this.rules.minDistanceM || distanceM > this.rules.maxDistanceM) {
      failed.push("distance");
    }
  }

  /** Rule (r): the standing point is in the POI's room (true when that is not asked or not known). */
  private inRoom(stand: [number, number]): boolean {
    const room = this.target.room;
    return !(this.rules.sameRoom && room && room.length > 2) || insidePolygon(stand, room);
  }

  /** Rule (f): the standing point is in front of the POI's front face, at the face distance and within its angle. */
  private facesFront(stand: [number, number]): boolean {
    const rules = this.rules;
    const [bx, by] = [this.target.box!.centre[0], this.target.box!.centre[1]];
    const [nx, ny] = this.front!.normal;
    const vx = stand[0] - bx, vy = stand[1] - by;
    const out = vx * nx + vy * ny;
    const fromFace = out - this.front!.halfDepth;
    const angle = Math.acos(Math.max(-1, Math.min(1, out / Math.max(Math.hypot(vx, vy), 1e-9))));
    return !(out <= 0 || fromFace < rules.faceMinM || fromFace > rules.faceMaxM || angle > rules.faceHalfAngleRad);
  }

  /**
   * True when a standing point passes the rules that do not depend on the heading (room, front
   * face or distance): `accepts` can be true there for some heading. The route search asks this
   * once per cell and leaves out the cells where it is false (view-search.ts `mayAccept`). The
   * room test, the costly one, runs last.
   */
  mayAccept(stand: [number, number]): boolean {
    const rules = this.rules;
    if (rules.frontFace && this.front && this.target.box) {
      if (!this.facesFront(stand)) return false;
    } else {
      const [tx, ty, tz] = this.target.centre;
      const distanceM = Math.hypot(tx - stand[0], ty - stand[1], tz - rules.cameraHeightM);
      if (distanceM < rules.minDistanceM || distanceM > rules.maxDistanceM) return false;
    }
    return this.inRoom(stand);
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
    const pitch = Math.atan2(tz - camera[2], horizontal);
    return { headingRad: Math.atan2(ty - stand[1], tx - stand[0]), pitchRad: Math.max(pitch, -this.rules.maxDownPitchRad) };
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
