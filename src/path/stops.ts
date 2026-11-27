// Stops along the capture path: the points the left / right arrows jump between while the path
// plays (captures.studio's "previous / next view"). Pure logic, no DOM or three.js.
//
// A stop starts where the capture camera enters another room and stays there for a while, so
// each stop is one stretch of the walk in one room. Long stretches are split evenly and very
// short ones are merged into the one before. Without rooms the path is cut into equal pieces.
//
// Times are capture (video) seconds, as in poses.json.

export interface Stop {
  /** Capture time where the stop starts, seconds. */
  t: number;
  /** Room id the camera is in during the stop, or null. */
  room: string | null;
}

export interface StopOptions {
  /** A room change counts only when the camera stays in the new room this long, seconds. */
  minDwell?: number;
  /** Stops shorter than this are merged into the previous one, seconds. */
  minLength?: number;
  /** Stops longer than this are split into equal parts, seconds. */
  maxLength?: number;
}

const DEFAULTS: Required<StopOptions> = { minDwell: 3, minLength: 6, maxLength: 40 };

/**
 * Stops for a path given pose times (ascending) and the room of each pose (null when the pose is
 * in no room, or when the scene has no rooms).
 */
export function pathStops(times: number[], rooms: (string | null)[], options: StopOptions = {}): Stop[] {
  const { minDwell, minLength, maxLength } = { ...DEFAULTS, ...options };
  if (times.length === 0) return [];
  const start = times[0];
  const end = times[times.length - 1];

  // Room of each pose, with gaps (null) filled by the room before.
  const filled: (string | null)[] = [];
  let last: string | null = null;
  for (let i = 0; i < times.length; i++) {
    last = rooms[i] ?? last;
    filled.push(last);
  }
  const firstRoom = filled.find((r) => r !== null) ?? null;

  // Room changes that last at least `minDwell`.
  let stops: Stop[] = [{ t: start, room: firstRoom }];
  for (let i = 1; i < times.length; i++) {
    const room = filled[i];
    const current = stops[stops.length - 1].room;
    if (room === null || room === current) continue;
    let j = i;
    while (j + 1 < times.length && filled[j + 1] === room) j++;
    if (times[j] - times[i] >= minDwell || j === times.length - 1) stops.push({ t: times[i], room });
    i = j;
  }

  // Merge stops that are too short into the previous one.
  const merged: Stop[] = [];
  for (let k = 0; k < stops.length; k++) {
    const next = k + 1 < stops.length ? stops[k + 1].t : end;
    if (merged.length > 0 && next - stops[k].t < minLength) continue;
    merged.push(stops[k]);
  }
  stops = merged;

  // Split long stops into equal parts.
  const split: Stop[] = [];
  for (let k = 0; k < stops.length; k++) {
    const from = stops[k].t;
    const to = k + 1 < stops.length ? stops[k + 1].t : end;
    const parts = Math.max(1, Math.ceil((to - from) / maxLength));
    for (let p = 0; p < parts; p++) split.push({ t: from + ((to - from) * p) / parts, room: stops[k].room });
  }
  return split;
}

/** Index of the stop that contains time `t`. */
export function stopIndexAt(stops: Stop[], t: number): number {
  let index = 0;
  for (let k = 0; k < stops.length; k++) if (stops[k].t <= t + 1e-6) index = k;
  return index;
}

/**
 * Where "previous" goes from time `t`: the start of the current stop when more than `grace`
 * seconds into it, else the start of the stop before (like a music player's back button).
 */
export function previousStop(stops: Stop[], t: number, grace = 1.5): number {
  const index = stopIndexAt(stops, t);
  if (t - stops[index].t > grace || index === 0) return stops[index].t;
  return stops[index - 1].t;
}

/** Start of the stop after the one containing `t`, or null at the last stop. */
export function nextStop(stops: Stop[], t: number): number | null {
  const index = stopIndexAt(stops, t);
  return index + 1 < stops.length ? stops[index + 1].t : null;
}
