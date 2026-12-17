// Directions for a visitor who walks a route on their own (directions mode, src/nav/director.ts):
// where along the route they stand, how far is left, which way the HUD's arrow points, and what
// to do next in words ("Turn left in 4 m", "Take the stairs down", "Turn around").
//
// The arrow points along the route, not at the destination: at a spot LOOK_AHEAD_M ahead on the
// route, or at the next corner when that is nearer, so it never points through a wall. The
// instruction comes from the route's corners (the kit's `turnSteps`) and, when the plan has them,
// its level changes (stairs or ramps); a level change that comes before the next corner is said
// first. Whatever the route does next, a visitor facing well away from it is first told to turn.
//
// Pure logic on floor-frame polylines (metres); no DOM or three.js, so Node tests run it.
// Angles: floor-frame headings in radians, 0 = +x, counter-clockwise (the kit's convention, as
// `kit.headingFromYaw` returns them); a positive relative angle is to the visitor's left, as in
// `turnSteps`.

import { turnSteps, type Vec2 } from "./kit/navkit.js";
import type { LevelChange as RouteLevelChange } from "./levels.ts";

/** The arrow points at the route this far ahead of the visitor, metres (or at a nearer corner). */
export const LOOK_AHEAD_M = 1.75;
/** Corners nearer than this (metres) are passed over by the arrow: it looks on to the next leg. */
export const MIN_AHEAD_M = 0.5;
/** A corner or level change this near (metres) is announced as "now" (no distance). */
export const NOW_M = 1.5;
/** Corners and level changes are announced from this far ahead, metres; further away it is "Go straight". */
export const ANNOUNCE_M = 12;
/** Corners nearer than this to the visitor (metres) are taken as reached (a re-planned start's jog). */
const PASSED_M = 0.3;
/** Facing more than this far from the route (radians), the visitor is told to turn around. */
export const AROUND_RAD = (120 * Math.PI) / 180;
/** Facing more than this far from the route (radians), the visitor is told to turn left or right first. */
export const FACE_RAD = (55 * Math.PI) / 180;

/**
 * What guidance reads of a level change on the route (`PlanFound.levelChanges`, levels.ts): it
 * runs from `startM` to `endM` metres along the route from its start, up or down, on stairs or a
 * slope (stairs when the kind is not given).
 */
export type LevelChange = Pick<RouteLevelChange, "startM" | "endM" | "direction"> & { kind?: RouteLevelChange["kind"] };

export type GuidanceKind = "straight" | "left" | "right" | "around" | "up" | "down" | "arrive";

export interface Guidance {
  /** Metres along the route from its start to the visitor's spot on it. */
  alongM: number;
  /** Metres along the route still to walk. */
  remainingM: number;
  /** How far the visitor stands from the route, metres. */
  offM: number;
  /** The point the arrow points at (floor frame). */
  target: Vec2;
  /** From the visitor's heading to `target`, radians in (-π, π]; positive is to the left. */
  arrowRad: number;
  kind: GuidanceKind;
  /** What to do, without a distance ("Turn left"): it changes only when the action does. */
  action: string;
  /** Metres to where the action is due, or null when it is due now. */
  inM: number | null;
}

/** Angle wrapped to (-π, π]. */
export function wrapAngle(angle: number): number {
  const a = ((angle + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
  return a === -Math.PI ? Math.PI : a;
}

/** Length of a polyline, metres. */
export function polylineLengthM(polyline: readonly Vec2[]): number {
  let length = 0;
  for (let i = 1; i < polyline.length; i++) length += Math.hypot(polyline[i][0] - polyline[i - 1][0], polyline[i][1] - polyline[i - 1][1]);
  return length;
}

/** The point `distanceM` metres along a polyline (clamped to its ends). */
export function pointAlong(polyline: readonly Vec2[], distanceM: number): Vec2 {
  if (polyline.length === 0) return [0, 0];
  let left = Math.max(0, distanceM);
  for (let i = 1; i < polyline.length; i++) {
    const [ax, ay] = polyline[i - 1];
    const [bx, by] = polyline[i];
    const length = Math.hypot(bx - ax, by - ay);
    if (length >= left && length > 0) return [ax + ((bx - ax) * left) / length, ay + ((by - ay) * left) / length];
    left -= length;
  }
  const last = polyline[polyline.length - 1];
  return [last[0], last[1]];
}

/**
 * Where a point is along a polyline: the distance along it to the nearest point on it, and how
 * far the point is from that nearest point. Ties go to the earlier part of the route.
 */
export function locateOnPolyline(polyline: readonly Vec2[], point: Vec2): { alongM: number; offM: number } {
  if (polyline.length < 2) return { alongM: 0, offM: polyline.length ? Math.hypot(point[0] - polyline[0][0], point[1] - polyline[0][1]) : 0 };
  let best = { alongM: 0, offM: Infinity };
  let start = 0;
  for (let i = 1; i < polyline.length; i++) {
    const [ax, ay] = polyline[i - 1];
    const [bx, by] = polyline[i];
    const dx = bx - ax, dy = by - ay;
    const length2 = dx * dx + dy * dy;
    const t = length2 > 0 ? Math.max(0, Math.min(1, ((point[0] - ax) * dx + (point[1] - ay) * dy) / length2)) : 0;
    const off = Math.hypot(point[0] - ax - t * dx, point[1] - ay - t * dy);
    const length = Math.sqrt(length2);
    if (off < best.offM - 1e-9) best = { alongM: start + t * length, offM: off };
    start += length;
  }
  return best;
}

/**
 * The spot the arrow points at for a visitor `alongM` metres along the route: LOOK_AHEAD_M
 * further on, or the first corner at least MIN_AHEAD_M ahead when that is nearer, or the end.
 */
export function lookAheadPoint(polyline: readonly Vec2[], alongM: number): Vec2 {
  const total = polylineLengthM(polyline);
  let distance = Math.min(alongM + LOOK_AHEAD_M, total);
  let at = 0;
  for (let i = 1; i < polyline.length - 1; i++) {
    at += Math.hypot(polyline[i][0] - polyline[i - 1][0], polyline[i][1] - polyline[i - 1][1]);
    if (at - alongM >= MIN_AHEAD_M) {
      distance = Math.min(distance, at);
      break;
    }
  }
  return pointAlong(polyline, distance);
}

/** Relative angle from a heading to the direction from `from` to `to`, radians, positive to the left; 0 when they coincide. */
export function relativeAngle(from: Vec2, to: Vec2, headingRad: number): number {
  const dx = to[0] - from[0], dy = to[1] - from[1];
  if (Math.hypot(dx, dy) < 1e-9) return 0;
  return wrapAngle(Math.atan2(dy, dx) - headingRad);
}

/** "4.3 m" under 10 m, "23 m" from there: a remaining distance for the HUD. */
export function formatDistance(metres: number): string {
  const m = Math.max(0, metres);
  return m < 9.95 ? `${m.toFixed(1)} m` : `${Math.round(m)} m`;
}

/** "Turn left in 4 m": an instruction with its distance in whole metres, or the action alone when it is due now. */
export function instructionText(guidance: Pick<Guidance, "action" | "inM">): string {
  return guidance.inM === null ? guidance.action : `${guidance.action} in ${Math.max(1, Math.round(guidance.inM))} m`;
}

/**
 * Directions for a visitor at floor point `here` facing `headingRad`, on a route `polyline`
 * (floor frame, from the route's start to its end). `levelChanges` is optional: plans from the
 * single-level planner have none.
 */
export function guide(polyline: readonly Vec2[], here: Vec2, headingRad: number, levelChanges: readonly LevelChange[] = []): Guidance {
  const total = polylineLengthM(polyline);
  const { alongM, offM } = locateOnPolyline(polyline, here);
  const remainingM = Math.max(0, total - alongM);
  const target = lookAheadPoint(polyline, alongM);
  const arrowRad = relativeAngle(here, target, headingRad);
  const base = { alongM, remainingM, offM, target, arrowRad };

  // Facing away from the route comes first: nothing else makes sense until they face it.
  if (Math.abs(arrowRad) > AROUND_RAD) return { ...base, kind: "around", action: "Turn around", inM: null };
  if (Math.abs(arrowRad) > FACE_RAD) {
    const left = arrowRad > 0;
    return { ...base, kind: left ? "left" : "right", action: left ? "Turn left" : "Turn right", inM: null };
  }

  // The next corner ahead (left or right) and the end of the route.
  let corner: { atM: number; turn: "left" | "right" } | null = null;
  let at = 0;
  for (const step of turnSteps(polyline as Vec2[])) {
    at += step.go_m;
    if (step.turn === "arrive") break;
    if (at - alongM >= PASSED_M) {
      corner = { atM: at, turn: step.turn };
      break;
    }
  }

  // A level change still ahead (or under way) that comes before the next corner is said first.
  const nextCornerM = corner ? corner.atM - alongM : remainingM;
  const level = levelChanges
    .filter((change) => change.endM - alongM > 0)
    .sort((a, b) => a.startM - b.startM)[0];
  if (level && level.startM - alongM <= nextCornerM) {
    const kind = level.direction;
    const stairs = level.kind === "slope" ? `Go ${kind} the slope` : `Take the stairs ${kind}`;
    const toStartM = level.startM - alongM;
    if (toStartM <= 0) return { ...base, kind, action: kind === "up" ? "Keep going up" : "Keep going down", inM: null };
    if (toStartM <= NOW_M) return { ...base, kind, action: stairs, inM: null };
    if (toStartM <= ANNOUNCE_M) return { ...base, kind, action: stairs, inM: toStartM };
    return { ...base, kind: "straight", action: "Go straight", inM: null };
  }

  if (corner) {
    const toCornerM = corner.atM - alongM;
    const action = corner.turn === "left" ? "Turn left" : "Turn right";
    if (toCornerM <= NOW_M) return { ...base, kind: corner.turn, action, inM: null };
    if (toCornerM <= ANNOUNCE_M) return { ...base, kind: corner.turn, action, inM: toCornerM };
    return { ...base, kind: "straight", action: "Go straight", inM: null };
  }

  // The last leg.
  if (remainingM <= NOW_M) return { ...base, kind: "arrive", action: "Almost there", inM: null };
  if (remainingM <= ANNOUNCE_M) return { ...base, kind: "arrive", action: "Arrive", inM: remainingM };
  return { ...base, kind: "straight", action: "Go straight", inM: null };
}
