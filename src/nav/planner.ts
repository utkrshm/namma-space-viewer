// Route planner on the navigation grid: A* with a clearance margin, line-of-sight smoothing,
// a distance and walk-time estimate, and a readable message when no route exists.
//
// Frames and units: floor frame, metres (x, y on the floor, y up on the plan), the grid of
// `spacegen/navmap.py` (5 cm cells, row-major [iy, ix], row 0 = smallest y). Nothing here
// touches three.js or the page, so Node tests run it on a real bundle.
//
// Body radius: the grid's walkable cells already keep `agent_radius` (0.25 m) from every
// obstacle, so a point-sized walker on them is a 0.25 m-wide body. The planner can ask for
// an extra margin on top: it first plans on the cells at least `marginM` further from
// obstacles and falls back to the grid's own cells when that margin closes a passage (a
// doorway) or the points cannot be reached with it. The tier used is reported in the result.

import { cellsSegmentFree, centreOf, createWalk, isWalkable, smoothCells, snap, turnSteps, type Grid, type GridWalk, type RouteStep, type Vec2, type WalkOptions } from "./kit/navkit.js";
import { gridRoute } from "./grid-route.ts";
import type { LevelChange } from "./levels.ts";
import type { ViewGoal } from "./view-goal.ts";
import { searchViewLevels, type ViewSearchOptions } from "./view-search.ts";

/** Walking speed of the time estimate and of the guided walk, m/s. */
export const WALKING_SPEED_MPS = 1.2;
/** Extra clearance from obstacles asked for before falling back to the grid's own cells, m. */
export const DEFAULT_MARGIN_M = 0;

export interface PlannerOptions {
  /** Extra margin from obstacles on top of the grid's body radius, metres (default 0: the grid as it is). */
  marginM?: number;
  /** Walking speed for the time estimate, m/s (1.2). */
  speed?: number;
}

export interface PlanFound {
  found: true;
  /** Floor points, from the snapped start to the snapped goal; line-of-sight smoothed. */
  polyline: Vec2[];
  length_m: number;
  /** length / speed, seconds. */
  duration_s: number;
  steps: RouteStep[];
  /** Extra margin the route keeps (m): the requested one, or 0 after the fallback. */
  marginM: number;
  /** True when the requested margin could not be kept. */
  reducedMargin: boolean;
  /** Requested ends (the polyline starts and ends on the walkable cells they snapped to). */
  from: Vec2;
  to: Vec2;
  /** Present for a route to a view goal (`planToView`): where the walk stops and what it sees there. */
  view?: PlanView;
  /**
   * Where the route goes up or down a level (stairs, a ramp), in route order (levels.ts
   * `LevelChange`). Set by the viewer's planner (clear-planner.ts) on scenes with local floors;
   * empty when the route stays on one level, absent on scenes with one floor plane.
   */
  levelChanges?: LevelChange[];
  /**
   * True when no level-safe route was found and this one steps across a ledge (a stage edge, a
   * tier wall) where the mesh shows no stairs. Set by the viewer's planner on scenes with local floors.
   */
  crossesDrop?: boolean;
}

/** The stop of a view route: the POI, the distance to it, and the final turn to face it. */
export interface PlanView {
  poiId: string;
  /** The stop (floor xy, metres): the end of the polyline. */
  stop: Vec2;
  /** Camera to POI centre at the stop, 3D, metres. */
  distanceM: number;
  /** Angle between the heading at the stop and the POI, degrees (inside the 60 degree view when <= 30). */
  offsetDeg: number;
  /** Heading the camera turns to at the stop to face the POI (radians, floor frame). */
  finalHeadingRad: number;
  /** Pitch at the stop to look at the POI centre (radians, negative looks down). */
  finalPitchRad: number;
}

export interface PlanFailure {
  found: false;
  code: "start_unwalkable" | "goal_unwalkable" | "disconnected" | "no_view";
  /** Sentence to show to the user. */
  message: string;
}

export type Plan = PlanFound | PlanFailure;

const MESSAGES: Record<PlanFailure["code"], string> = {
  start_unwalkable: "You are not on a walkable spot (a wall, furniture or unmapped floor is in the way). Move to the open floor and try again.",
  goal_unwalkable: "That destination is not on walkable floor. Pick a point on the open floor, or a place from the list.",
  disconnected: "There is no walkable way to that spot from here: it is closed off by walls, furniture or an unmapped gap.",
  no_view: "No spot with a clear view of that object can be reached from here: walls or furniture block the view from every nearby walkable spot.",
};

/** Look-back distance that defines the heading at a route's stop, metres (as `searchView`). */
const APPROACH_M = 0.5;

/** Heading of the walk over the last `APPROACH_M` metres of a polyline, or `fallback` when it has not moved. */
function approachAlong(polyline: Vec2[], fallback: number | null): number | null {
  const [sx, sy] = polyline[polyline.length - 1];
  for (let i = polyline.length - 2; i >= 0; i--) {
    const [x, y] = polyline[i];
    if (Math.hypot(sx - x, sy - y) >= APPROACH_M) return Math.atan2(sy - y, sx - x);
  }
  return polyline.length > 1 && Math.hypot(sx - polyline[0][0], sy - polyline[0][1]) > 0
    ? Math.atan2(sy - polyline[0][1], sx - polyline[0][0])
    : fallback;
}

/** Copy of `grid` whose walkable cells are those at least `marginM` further from obstacles than the grid's own. */
export function shrinkGrid(grid: Grid, marginM: number): Grid {
  const need = Math.round(marginM / grid.cell);
  if (need <= 0) return grid;

  // `clear` is the distance, in cells, to the nearest non-walkable cell (0 = not walkable).
  const walk = Uint8Array.from(grid.clear, (value) => (value > need ? 1 : 0));
  return { ...grid, walk };
}

export class RoutePlanner {
  readonly speed: number;
  readonly marginM: number;
  /** The grid as built by spacegen. */
  readonly grid: Grid;
  /** The grid with the extra margin; the same object as `grid` when the margin is 0. */
  readonly roomyGrid: Grid;

  constructor(grid: Grid, options: PlannerOptions = {}) {
    this.grid = grid;
    this.marginM = options.marginM ?? DEFAULT_MARGIN_M;
    this.speed = options.speed ?? WALKING_SPEED_MPS;
    this.roomyGrid = shrinkGrid(grid, this.marginM);
  }

  /** The grid a plan was made on: needed to build a walk that stays inside the same cells. */
  gridOf(plan: PlanFound): Grid {
    return plan.reducedMargin ? this.grid : this.roomyGrid;
  }

  /** Plan a route between two floor points. Both snap to the nearest walkable cell (within the grid's snap limit). */
  plan(from: Vec2, to: Vec2): Plan {
    const attempts = this.roomyGrid === this.grid ? [this.grid] : [this.roomyGrid, this.grid];
    let failure: PlanFailure | null = null;

    for (const grid of attempts) {
      const result = gridRoute(grid, from, to);
      if (!result.found) {
        // Only the grid's own cells decide the reason shown to the user.
        failure = { found: false, code: result.code as PlanFailure["code"], message: MESSAGES[result.code as PlanFailure["code"]] };
        continue;
      }

      const reduced = grid === this.grid && this.roomyGrid !== this.grid;
      const polyline = this.joinEnds(result.polyline, from, to);
      const length = polylineLength(polyline);
      return {
        found: true,
        polyline,
        length_m: length,
        duration_s: length / this.speed,
        steps: result.steps,
        marginM: reduced ? 0 : this.marginM,
        reducedMargin: reduced,
        from,
        to,
      };
    }
    return failure!;
  }

  /**
   * A route planned on the margin grid starts and ends on cells that grid snapped to, which can
   * be up to a snap limit from where the points really are. Put the grid's own snapped ends
   * back on the polyline when the straight piece to them lies on walkable cells, so short
   * routes keep their true length.
   */
  private joinEnds(polyline: Vec2[], from: Vec2, to: Vec2): Vec2[] {
    if (this.roomyGrid === this.grid) return polyline;
    const out = polyline.slice();
    const start = this.snapped(from);
    const goal = this.snapped(to);
    if (start && !sameSpot(start, out[0]) && this.straightFree(start, out[0])) out.unshift(start);
    if (goal && !sameSpot(goal, out[out.length - 1]) && this.straightFree(out[out.length - 1], goal)) out.push(goal);
    return out;
  }

  private snapped(point: Vec2): Vec2 | null {
    const cell = snap(this.grid, point[0], point[1]);
    return cell ? cellCentre(this.grid, cell[0], cell[1]) : null;
  }

  /** True when the straight piece between two floor points lies on the grid's walkable cells. */
  private straightFree(a: Vec2, b: Vec2): boolean {
    const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / (this.grid.cell / 4)));
    for (let k = 0; k <= n; k++) {
      if (!isWalkable(this.grid, a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n)) return false;
    }
    return true;
  }

  /** Guided walk (floor frame) along a plan, on the cells the plan was made on. */
  walk(plan: PlanFound, options: WalkOptions = {}): GridWalk {
    const grid = this.gridOf(plan);
    return createWalk(grid, { ...plan, found: true, start_cell: [0, 0], goal_cell: [0, 0] }, { speed: this.speed, ...options });
  }

  /**
   * Route from a floor point to a view goal (a POI seen from a standing point, see `view-goal.ts`).
   * The walk stops at the first walkable point that the goal accepts, not at a fixed cell next to
   * the POI. `startHeading` (radians, or null) is the camera's heading at the start.
   */
  planToView(from: Vec2, goal: ViewGoal, startHeading: number | null = null, search: ViewSearchOptions = {}): Plan {
    return this.planToFirstView(from, [goal], startHeading, search).plan;
  }

  /**
   * `planToView` for the same POI's goals, best first (view-goal.ts `RELAXED`): the route to the
   * first goal that any walk meets (`level`: its index; null when none is). The same as trying
   * `planToView` with each goal in turn, in one search (view-search.ts `searchViewLevels`).
   * `expanded`: the states the search visited.
   */
  planToFirstView(from: Vec2, goals: ViewGoal[], startHeading: number | null = null, search: ViewSearchOptions = {}): { plan: Plan; level: number | null; expanded: number } {
    const start = snap(this.grid, from[0], from[1]);
    if (!start) return { plan: { found: false, code: "start_unwalkable", message: MESSAGES.start_unwalkable }, level: null, expanded: 0 };
    if (goals.length === 0) return { plan: { found: false, code: "no_view", message: MESSAGES.no_view }, level: null, expanded: 0 };

    // Every goal is the same POI: the search heads for its centre.
    const [tx, ty] = goals[0].target.centre;
    const found = searchViewLevels(
      this.grid,
      centreOf(this.grid, start[0], start[1]),
      startHeading,
      // A goal without the heading-free pre-test (a stand-in in a test, say) is asked about every cell.
      goals.map((goal) => ({ accepts: (xy: Vec2, approach: number) => goal.accepts(xy, approach), mayAccept: goal.mayAccept ? (xy: Vec2) => goal.mayAccept(xy) : undefined })),
      { ...search, towards: [tx, ty] },
    );
    if (!found.found) {
      const code = found.code === "start_unwalkable" ? "start_unwalkable" : "no_view";
      return { plan: { found: false, code, message: MESSAGES[code] }, level: null, expanded: found.expanded };
    }
    return { plan: this.viewPlan(from, goals[found.level], found.cells, found.approachRad, startHeading), level: found.level, expanded: found.expanded };
  }

  /** The plan along the cells a view search found to `goal` (`approachRad`: the heading the search saw at the stop). */
  private viewPlan(from: Vec2, goal: ViewGoal, cells: Array<[number, number]>, approachRad: number, startHeading: number | null): PlanFound {
    const [tx, ty] = goal.target.centre;
    // Smooth the cell path like a plain route, but keep the last APPROACH_M metres as walked
    // cells: the heading at the stop is then the one the goal test saw. If that still fails, walk
    // the raw cells (they pass the goal by construction).
    const end = centreOf(this.grid, cells[cells.length - 1][0], cells[cells.length - 1][1]) as Vec2;
    let tail = cells.length - 1;
    while (tail > 0) {
      const [y, x] = cells[tail];
      if (Math.hypot(centreOf(this.grid, y, x)[0] - end[0], centreOf(this.grid, y, x)[1] - end[1]) >= APPROACH_M) break;
      tail -= 1;
    }
    // The last APPROACH_M metres are one straight leg when it lies on walkable cells: its heading
    // is the approach heading the goal test used, and it has no staircase turns.
    const head = smoothCells(this.grid, cells.slice(0, tail + 1));
    const last = cells[cells.length - 1];
    const straight = tail < cells.length - 1 && cellsSegmentFree(this.grid, cells[tail], last);
    const tailCells = straight ? [last] : cells.slice(tail + 1);
    const smoothed = [...head, ...tailCells].map(([iy, ix]) => centreOf(this.grid, iy, ix) as Vec2);
    const raw = cells.map(([iy, ix]) => centreOf(this.grid, iy, ix) as Vec2);
    const stopOf = (polyline: Vec2[]) => polyline[polyline.length - 1];
    const smoothApproach = approachAlong(smoothed, startHeading);
    const usable = smoothApproach !== null && goal.accepts(stopOf(smoothed), smoothApproach);
    const polyline = usable ? smoothed : raw;
    const approach = usable ? smoothApproach! : approachRad;

    const stop = stopOf(polyline);
    const check = goal.check(stop, approach);
    const final = goal.finalView(stop);
    const length = polylineLength(polyline);
    return {
      found: true,
      polyline,
      length_m: length,
      duration_s: length / this.speed,
      steps: turnSteps(polyline),
      marginM: 0,
      reducedMargin: false,
      from,
      to: [tx, ty],
      view: {
        poiId: goal.target.id,
        stop,
        distanceM: check.distanceM,
        offsetDeg: (check.offsetRad * 180) / Math.PI,
        finalHeadingRad: final.headingRad,
        finalPitchRad: final.pitchRad,
      },
    };
  }

  /** True when a floor point lies on a walkable cell of the grid. */
  isWalkable(point: Vec2): boolean {
    return isWalkable(this.grid, point[0], point[1]);
  }
}

const sameSpot = (a: Vec2, b: Vec2): boolean => Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-9;

function polylineLength(polyline: Vec2[]): number {
  let length = 0;
  for (let i = 1; i < polyline.length; i++) length += Math.hypot(polyline[i][0] - polyline[i - 1][0], polyline[i][1] - polyline[i - 1][1]);
  return length;
}

/** Floor point at the centre of the grid cell (iy, ix). */
export function cellCentre(grid: Grid, iy: number, ix: number): Vec2 {
  return centreOf(grid, iy, ix) as Vec2;
}

/** "1 min 05 s" / "42 s": a walk time for the panel. */
export function formatDuration(seconds: number): string {
  const total = Math.max(1, Math.round(seconds));
  if (total < 60) return `${total} s`;
  return `${Math.floor(total / 60)} min ${String(total % 60).padStart(2, "0")} s`;
}
