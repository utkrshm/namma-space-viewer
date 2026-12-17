// A guided walk that carries on at the speed the camera already has. When a walk is planned again
// part-way (src/nav/director.ts: a contact with the movement boundary, the camera off the route,
// or a shorter way), the new route starts where the camera is; walking it from a standstill would
// stop the camera for a moment. `continueWalk` keeps the path of the kit's walk (`createWalk`:
// corners rounded on the plan's grid) and gives it a new timing: from `startSpeed` up to walking
// speed, then down to a stop at the end. The heading follows the path ahead with the same turn
// rate limit, starting from the camera's heading.
//
// Pure logic, floor frame (metres, radians); no three.js.

import type { GridWalk, Vec2, WalkState } from "./kit/navkit.js";

/** What a walk planned again part-way is weighed by (a PlanFound of src/nav/planner.ts). */
export interface SpliceCandidate {
  length_m: number;
  crossesDrop?: boolean;
}

/**
 * Whether the camera's walk takes the route planned again from where it is: when it has strayed
 * off its path, or when the new route's length differs from the rest of the current one by more
 * than `differsM`. Never a route that crosses a drop (a stage or tier edge) in place of one that
 * does not: the planner falls back to such routes only when its level-safe tiers find none from
 * the start it was given, and a start a few centimetres off the path is no reason to step off a
 * ledge; the walk goes on along its own route.
 */
export function takesReplan(current: SpliceCandidate, replanned: SpliceCandidate, remainingM: number, strayed: boolean, differsM: number): boolean {
  if (replanned.crossesDrop && !current.crossesDrop) return false;
  return strayed || Math.abs(replanned.length_m - remainingM) > differsM;
}

export interface ContinueOptions {
  /** Speed at t = 0, m/s (the camera's speed when the walk is planned again). */
  startSpeed: number;
  /** Walking speed, m/s. */
  speed: number;
  /** Speeding up and slowing down, m/s² (the kit's walk uses 1.0). */
  accel: number;
  /** The heading looks at the path this far ahead, metres. */
  lookAhead: number;
  /** Largest heading change, rad/s. */
  turnRate: number;
  /** Floor-frame heading at t = 0, radians. */
  startHeading: number;
}

const wrap = (a: number): number => ((a + 3 * Math.PI) % (2 * Math.PI)) - Math.PI;

/** Distance walked against time for a walk of `length` metres that starts at `v0` m/s. */
function timing(length: number, v0: number, speed: number, accel: number): { duration: number; distanceAt(t: number): number } {
  if (length <= 0) return { duration: 0, distanceAt: () => 0 };
  const start = Math.min(Math.max(v0, 0), speed);
  // Too short to stop at the usual rate: slow down evenly from the start speed instead.
  if ((start * start) / (2 * accel) >= length) {
    const duration = (2 * length) / start;
    const decel = start / duration;
    return { duration, distanceAt: (t) => (t >= duration ? length : start * t - 0.5 * decel * t * t) };
  }
  // Up from the start speed to the peak, cruise, then down to a stop (a trapezoid, or a triangle when short).
  let peak = speed;
  let up = (peak * peak - start * start) / (2 * accel);
  let down = (peak * peak) / (2 * accel);
  if (up + down > length) {
    peak = Math.sqrt(accel * length + (start * start) / 2);
    up = (peak * peak - start * start) / (2 * accel);
    down = (peak * peak) / (2 * accel);
  }
  const tUp = (peak - start) / accel;
  const tCruise = (length - up - down) / peak;
  const tDown = peak / accel;
  const duration = tUp + tCruise + tDown;
  return {
    duration,
    distanceAt(t) {
      if (t <= 0) return 0;
      if (t >= duration) return length;
      if (t < tUp) return start * t + 0.5 * accel * t * t;
      if (t < tUp + tCruise) return up + peak * (t - tUp);
      const r = duration - t;
      return length - 0.5 * accel * r * r;
    },
  };
}

/** `walk`'s path with a timing that starts at `options.startSpeed` (see the file comment). */
export function continueWalk(walk: GridWalk, options: ContinueOptions): GridWalk {
  const path = walk.path;
  const cum = [0];
  for (let i = 1; i < path.length; i++) cum.push(cum[i - 1] + Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]));
  const length = cum[cum.length - 1] ?? 0;
  const { duration, distanceAt } = timing(length, options.startSpeed, options.speed, options.accel);

  const pointAt = (s: number): Vec2 => {
    const d = Math.min(Math.max(s, 0), length);
    let lo = 0, hi = cum.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] <= d) lo = mid;
      else hi = mid;
    }
    const span = cum[hi] - cum[lo];
    const f = span > 0 ? (d - cum[lo]) / span : 0;
    return [path[lo][0] + (path[hi][0] - path[lo][0]) * f, path[lo][1] + (path[hi][1] - path[lo][1]) * f];
  };
  const tangentAt = (s: number): number | null => {
    const a = pointAt(Math.max(s - 0.05, 0));
    const b = pointAt(Math.min(s + Math.max(options.lookAhead, 0.05), length));
    return Math.hypot(b[0] - a[0], b[1] - a[1]) > 1e-9 ? Math.atan2(b[1] - a[1], b[0] - a[0]) : null;
  };

  // Tabulated once, as the kit does, so at(t) does not depend on call order.
  const dt = 1 / 60;
  const count = Math.ceil(duration / dt) + 1;
  const headings = new Float64Array(count);
  let heading = options.startHeading;
  headings[0] = heading;
  for (let i = 1; i < count; i++) {
    const target = tangentAt(distanceAt(i * dt)) ?? heading;
    const limit = options.turnRate * dt;
    heading += Math.max(-limit, Math.min(limit, wrap(target - heading)));
    headings[i] = heading;
  }
  const headingAt = (t: number): number => {
    const f = Math.min(Math.max(t, 0) / dt, count - 1);
    const i = Math.floor(f), j = Math.min(i + 1, count - 1);
    return headings[i] + wrap(headings[j] - headings[i]) * (f - i);
  };

  return {
    duration_s: duration,
    length_m: length,
    path,
    at(t: number): WalkState {
      const s = distanceAt(t);
      return { t: Math.min(Math.max(t, 0), duration), done: t >= duration, s_m: s, xy: pointAt(s), heading: headingAt(t) };
    },
  };
}

/** Speed of a walk at time `t`, m/s (a central difference over one frame). */
export function walkSpeedAt(walk: GridWalk, t: number): number {
  const h = 1 / 60;
  const a = Math.max(0, t - h), b = Math.min(walk.duration_s, t + h);
  return b > a ? (walk.at(b).s_m - walk.at(a).s_m) / (b - a) : 0;
}
