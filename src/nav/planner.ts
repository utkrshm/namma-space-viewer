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

import { centreOf, createWalk, isWalkable, route as gridRoute, snap, type Grid, type GridWalk, type RouteStep, type Vec2, type WalkOptions } from "./kit/navkit.js";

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
}

export interface PlanFailure {
  found: false;
  code: "start_unwalkable" | "goal_unwalkable" | "disconnected";
  /** Sentence to show to the user. */
  message: string;
}

export type Plan = PlanFound | PlanFailure;

const MESSAGES: Record<PlanFailure["code"], string> = {
  start_unwalkable: "You are not on a walkable spot (a wall, furniture or unmapped floor is in the way). Move to the open floor and try again.",
  goal_unwalkable: "That destination is not on walkable floor. Pick a point on the open floor, or a place from the list.",
  disconnected: "There is no walkable way to that spot from here: it is closed off by walls, furniture or an unmapped gap.",
};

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
