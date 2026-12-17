// Route planning that keeps the walker's clearance (BODY_RADIUS_M, src/body.ts) from the room
// mesh: plans on the grid cells whose body clearance to the mesh is at least that radius
// (mesh-grid.ts), and falls back to spacegen's own grid only where the mesh closes a passage for
// a body that wide (on New Home: the way into Room E). The tier a plan was made on is kept with
// it, so its guided walk stays on the same cells.
//
// Scenes with local floors (a stage, tiered seating: `grid.floor`, src/floor-height.ts) plan on
// levels first (levels.ts): two level-safe tiers, the mesh-clear cells and then all cells, both
// with the bridges the mesh shows at the top of stairs and without the ledge cells, so a route
// goes down the stairs instead of off the stage edge. The old tiers come after them, only for when
// no level-safe route exists; a plan from those that steps across a ledge is flagged
// (`PlanFound.crossesDrop`). Every plan on such a scene carries its level changes
// (`PlanFound.levelChanges`). Scenes without local floors have the old two tiers only.

import { BODY_RADIUS_M, SEATING_BODY_RADIUS_M, TURN_RADIUS_M } from "../body.ts";
import { FloorHeights, LOCAL_FLOOR_STEP_M } from "../floor-height.ts";
import type { BlockedCells } from "./blocked-cells.ts";
import type { Grid, GridWalk, NavKit, Vec2, WalkOptions } from "./kit/navkit.js";
import { bridgeCandidates, crossesLedge, floorOfCell, levelChanges, levelGrid, levelMap, trueFloorOfCells, walkingFloor, type LevelMap } from "./levels.ts";
import { gridWithClearance, meshClearanceFromTriangles } from "./mesh-grid.ts";
import { RoutePlanner, type Plan, type PlanFound } from "./planner.ts";
import type { ViewGoal } from "./view-goal.ts";

/** The body's height band for route clearance, metres above the floor: just above the floor to 0.3 m above the eye. */
const BODY_BAND_LOW_M = 0.1;
const BODY_ABOVE_EYE_M = 0.3;

/**
 * Guided-walk shape: corners rounded over TURN_RADIUS_M·√2 on each side where the floor allows (a
 * right-angle corner then turns with a radius of about TURN_RADIUS_M), the view looking 1.2 m
 * ahead and turning at most 1.6 rad/s (the kit's defaults: 0.6 m, 0.8 m, 2.2 rad/s).
 */
export const WALK_SHAPE: WalkOptions = { cornerRadius: TURN_RADIUS_M * Math.SQRT2, lookAhead: 1.2, turnRate: 1.6 };

/** The kit's viewer-to-floor map as a row-major 3x4 affine matrix (read off at the origin and the unit axes). */
export function floorFromViewerAffine(kit: NavKit): number[] {
  const o = kit.viewerToFloor([0, 0, 0]);
  const ex = kit.viewerToFloor([1, 0, 0]), ey = kit.viewerToFloor([0, 1, 0]), ez = kit.viewerToFloor([0, 0, 1]);
  return [0, 1, 2].flatMap((r) => [ex[r] - o[r], ey[r] - o[r], ez[r] - o[r], o[r]]);
}

/** Viewer-space triangles (9 numbers each) in the kit's floor frame (metres, z up). */
export function trianglesInFloorFrame(kit: NavKit, triangles: Float32Array): Float32Array {
  const m = floorFromViewerAffine(kit);
  const floor = new Float32Array(triangles.length);
  for (let i = 0; i + 2 < triangles.length; i += 3) {
    const x = triangles[i], y = triangles[i + 1], z = triangles[i + 2];
    floor[i] = m[0] * x + m[1] * y + m[2] * z + m[3];
    floor[i + 1] = m[4] * x + m[5] * y + m[6] * z + m[7];
    floor[i + 2] = m[8] * x + m[9] * y + m[10] * z + m[11];
  }
  return floor;
}

/** The walker's radius on a scene (src/body.ts): SEATING_BODY_RADIUS_M with local floors, else BODY_RADIUS_M. */
export function bodyRadiusOfKit(kit: NavKit): number {
  return FloorHeights.ofKit(kit) ? SEATING_BODY_RADIUS_M : BODY_RADIUS_M;
}

/** The floors of a scene with local floors, read from its mesh (`floorSurveyOfKit`). */
export interface FloorSurvey {
  /** The bundle's smoothed local floor per cell (m). */
  smoothed: Float32Array;
  /** The highest up-facing mesh surface near it per cell (levels.ts trueFloorOfCells), NaN where none. */
  trueFloor: Float32Array;
  /** The floor a body stands on (levels.ts walkingFloor): the collider's body floor and the clearance band's base. */
  walking: FloorHeights;
}

const floorSurveys = new WeakMap<Float32Array, { grid: object; survey: FloorSurvey }>();

/**
 * The floors of a scene with local floors from every mesh triangle (`surfaces`, viewer space,
 * floors included), or null on a scene with one floor plane. Kept per triangle array and grid,
 * so the collider (src/rooms/layer.ts) and the route survey share one reading.
 */
export function floorSurveyOfKit(kit: NavKit, surfaces: Float32Array): FloorSurvey | null {
  const heights = FloorHeights.ofKit(kit);
  if (!heights) return null;
  const kept = floorSurveys.get(surfaces);
  if (kept && kept.grid === kit.grid) return kept.survey;
  const grid = kit.grid;
  const smoothed = new Float32Array(grid.nx * grid.ny);
  for (let iy = 0; iy < grid.ny; iy++) {
    for (let ix = 0; ix < grid.nx; ix++) {
      smoothed[iy * grid.nx + ix] = heights.metresAt(grid.origin_xy[0] + (ix + 0.5) * grid.cell, grid.origin_xy[1] + (iy + 0.5) * grid.cell);
    }
  }
  const trueFloor = trueFloorOfCells(grid, smoothed, surfaces, floorFromViewerAffine(kit));
  const walking = FloorHeights.fromMetres(walkingFloor(grid, trueFloor, smoothed), grid, kit.frames);
  const survey = { smoothed, trueFloor, walking };
  floorSurveys.set(surfaces, { grid: kit.grid, survey });
  return survey;
}

/**
 * The collider's local-floor setup (src/rooms/mesh.ts MeshColliderSetup) for a scene: on a scene
 * with local floors, heights from the smoothed floor, the body's lower end LOCAL_FLOOR_STEP_M above
 * the walking floor read from `all` (every mesh triangle, viewer space); nothing on one floor plane.
 */
export function localFloorSetup(kit: NavKit, all: Float32Array): { floorAt?: (x: number, z: number) => number; bodyFloorAt?: (x: number, z: number) => number; bodyBottomM?: number; radiusM?: number } {
  const heights = FloorHeights.ofKit(kit);
  if (!heights) return {};
  const walking = floorSurveyOfKit(kit, all)!.walking;
  return { floorAt: (x, z) => heights.viewerY(x, z), bodyFloorAt: (x, z) => walking.viewerY(x, z), bodyBottomM: LOCAL_FLOOR_STEP_M, radiusM: SEATING_BODY_RADIUS_M };
}

/**
 * Body clearance (m) to the mesh for every cell of the kit's grid; `triangles` are viewer space.
 * On a scene with local floors the body's band is measured from the floor under each triangle
 * (`floor`: the walking floor, as the collider's body; default the smoothed local floor) and
 * starts at the collider's step height (LOCAL_FLOOR_STEP_M), as free fly does.
 * `measure`: the cells to measure (default: the grid's walkable cells).
 */
export function meshClearanceOfKit(kit: NavKit, triangles: Float32Array, measure: Uint8Array = kit.grid.walk, floorHeights: FloorHeights | null = null): Float32Array {
  const floor = trianglesInFloorFrame(kit, triangles);
  const eyeM = kit.eyeHeight() / kit.viewerUnitsPerMetre;
  const heights = FloorHeights.ofKit(kit) ? (floorHeights ?? FloorHeights.ofKit(kit)) : null;
  const low = heights ? LOCAL_FLOOR_STEP_M : BODY_BAND_LOW_M;
  return meshClearanceFromTriangles(kit.grid, floor, [low, eyeM + BODY_ABOVE_EYE_M], heights ? (x, y) => heights.metresAt(x, y) : null, measure);
}

/** What the planner knows of a scene's mesh: the body clearance per cell and, with local floors, its levels. */
export interface MeshSurvey {
  /** Body clearance (m) per cell: the grid's walkable cells and the bridge candidates. */
  clear: Float32Array;
  /** The levels (levels.ts), or null on a scene without local floors or without the mesh's floor. */
  levels: LevelMap | null;
  /** Time the survey took, milliseconds. */
  ms: number;
}

/**
 * Survey the mesh for planning. `triangles`: the collider's triangles (viewer space; what the
 * body can hit). `surfaces`: every mesh triangle (viewer space), floors included, for the true
 * floor of a scene with local floors; without them (or without local floors) only the clearance
 * is measured, exactly as before levels existed.
 */
export function meshSurveyOfKit(kit: NavKit, triangles: Float32Array, surfaces: Float32Array | null, radiusM = bodyRadiusOfKit(kit)): MeshSurvey {
  const started = performance.now();
  const floors = surfaces ? floorSurveyOfKit(kit, surfaces) : null;
  if (!floors) return { clear: meshClearanceOfKit(kit, triangles), levels: null, ms: performance.now() - started };
  const grid = kit.grid;
  const trueFloor = floors.trueFloor;
  const candidates = bridgeCandidates(grid, trueFloor);
  const measure = Uint8Array.from(grid.walk, (w, i) => w | candidates[i]);
  const clear = meshClearanceOfKit(kit, triangles, measure, floors.walking);
  const levels = levelMap(grid, trueFloor, clear, radiusM);
  return { clear, levels, ms: performance.now() - started };
}

/** The level-aware parts of a ClearPlanner: the level map and the floor heights for level changes. */
export interface PlannerLevels {
  map: LevelMap;
  /** Floor-frame z (m) of the smoothed local floor at a floor point. */
  heightAt: (xy: Vec2) => number;
  /** How many of the planner's tiers (the first ones) never cross a ledge. */
  safeTiers: number;
}

/**
 * The planner the viewer uses: mesh-clear cells first (BODY_RADIUS_M), then the grid as built.
 * With `levels` (a scene with local floors and its mesh), the two level-safe tiers come first.
 */
export function clearPlannerFor(kit: NavKit, clearance: Float32Array | null, radiusM = bodyRadiusOfKit(kit), levels: LevelMap | null = null): ClearPlanner {
  const plain = clearance ? [gridWithClearance(kit.grid, clearance, radiusM), kit.grid] : [kit.grid];
  const heights = FloorHeights.ofKit(kit);
  if (!levels || !clearance || !heights) return new ClearPlanner(plain);
  return new ClearPlanner([levelGrid(kit.grid, levels, clearance, radiusM), levelGrid(kit.grid, levels), ...plain], {
    map: levels,
    heightAt: (xy) => heights.metresAt(xy[0], xy[1]),
    safeTiers: 2,
  });
}

export class ClearPlanner {
  private readonly tiers: RoutePlanner[];
  private readonly tierOf = new WeakMap<PlanFound, number>();
  /** The levels of a scene with local floors, or null. */
  readonly levels: PlannerLevels | null;

  /**
   * `grids`: the grids to try, best first (the mesh-clear grid, then the grid as built; on a
   * scene with levels the level-safe grids before those). `levels`: the level map behind them.
   */
  constructor(grids: Grid[], levels: PlannerLevels | null = null) {
    this.tiers = grids.map((grid) => new RoutePlanner(grid));
    this.levels = levels;
  }

  /** Number of tiers (1 when there is no mesh to plan around). */
  get tierCount(): number {
    return this.tiers.length;
  }

  /** The tier a plan was made on: 0 = keeps the body's clearance from the mesh (and, with levels, never crosses a ledge). */
  tierOfPlan(plan: PlanFound): number {
    return this.tierOf.get(plan) ?? this.tiers.length - 1;
  }

  /** The grid (cells) a plan was made on. */
  gridOf(plan: PlanFound): Grid {
    return this.tiers[this.tierOfPlan(plan)].grid;
  }

  plan(from: Vec2, to: Vec2): Plan {
    return this.first((planner) => planner.plan(from, to));
  }

  /** True when a floor point is on the best tier's cells (where routes keep the body clearance). */
  walkable(xy: Vec2): boolean {
    return this.tiers[0].isWalkable(xy);
  }

  /** True when a floor point is on any tier's cells (the grid as built, bridges on a scene with levels). */
  onAnyTier(xy: Vec2): boolean {
    return this.tiers.some((tier) => tier.isWalkable(xy));
  }

  /** For checks: the view searches the last view plan ran (one per tier tried) and the states they visited. */
  lastViewWork = { searches: 0, expanded: 0 };

  /** How the last view plan ended: tier, rule level and what was relaxed, or the standing point. */
  lastGoal: { tier: number; level: number | null; relaxed: string } | null = null;

  /**
   * A route to a view of a POI. `goals` are the same POI's goal at stricter-to-looser rule levels
   * (view-goal.ts `RELAXED`). Keeping the body's clearance comes first: on each tier, best first,
   * try every level, then the POI's standing point `fallback` (when given); only then the next
   * tier. What was used is kept in `lastGoal` and logged. Every level of a tier is tried in one
   * search (RoutePlanner.planToFirstView): a level that no walk meets used to cost a search of the
   * whole floor each, a second or more for a POI on New Home.
   */
  planToView(from: Vec2, goals: ViewGoal[] | ViewGoal, startHeading: number | null = null, fallback: Vec2 | null = null, relaxed: string[] = []): Plan {
    const list = Array.isArray(goals) ? goals : [goals];
    const work = (this.lastViewWork = { searches: 0, expanded: 0 });
    let last: Plan | null = null;
    for (let tier = 0; tier < this.tiers.length; tier++) {
      // Every level at once: one search on this tier (RoutePlanner.planToFirstView).
      const { plan, level, expanded } = this.tiers[tier].planToFirstView(from, list, startHeading);
      work.searches += 1;
      work.expanded += expanded;
      if (plan.found) return this.keep(plan, tier, level, relaxed[level!] ?? String(level));
      last = plan;
      if (fallback) {
        const plan = this.tiers[tier].plan(from, fallback);
        if (plan.found) return this.keep(plan, tier, null, "every view rule: the POI's standing point");
        last = plan;
      }
    }
    return last!;
  }

  private keep(plan: PlanFound, tier: number, level: number | null, relaxed: string): Plan {
    this.found(plan, tier);
    this.lastGoal = { tier, level, relaxed };
    console.info(`walk to ${plan.view?.poiId ?? "a point"}: ${this.describeTier(tier)}, ${level === null ? "standing point" : `view rule level ${level}`}, relaxed: ${relaxed}`);
    return plan;
  }

  /** What a tier keeps, for the log. */
  private describeTier(tier: number): string {
    const safe = this.levels?.safeTiers ?? 0;
    if (tier < safe) return tier === 0 ? "keeps the body clearance, level-safe" : "clearance relaxed, level-safe";
    const plain = tier === safe ? "keeps the body clearance" : "grid as built (clearance relaxed)";
    return safe ? `${plain}, ledges not checked` : plain;
  }

  /** Keep the tier of a found plan and, on a scene with levels, add its level changes and the drop flag. */
  private found(plan: PlanFound, tier: number): void {
    this.tierOf.set(plan, tier);
    const levels = this.levels;
    if (!levels) return;
    const grid = this.tiers[0].grid;
    plan.levelChanges = levelChanges(plan.polyline, levels.heightAt, { trueHeightAt: (xy) => floorOfCell(grid, levels.map.floor, xy) });
    plan.crossesDrop = tier >= levels.safeTiers && crossesLedge(grid, levels.map.floor, plan.polyline);
  }

  /**
   * The same tiers, level-safe ones included, with the cells the movement boundary closed taken
   * out of each (blocked-cells.ts); the level data stays the same.
   */
  without(blocked: BlockedCells): ClearPlanner {
    return new ClearPlanner(this.tiers.map((tier) => blocked.apply(tier.grid)), this.levels);
  }

  /** The guided walk of a plan, with the walk shape above (options override it). */
  walk(plan: PlanFound, options: WalkOptions = {}): GridWalk {
    return this.tiers[this.tierOfPlan(plan)].walk(plan, { ...WALK_SHAPE, ...options });
  }

  private first(make: (planner: RoutePlanner) => Plan): Plan {
    let last: Plan | null = null;
    for (let i = 0; i < this.tiers.length; i++) {
      const plan = make(this.tiers[i]);
      if (plan.found) {
        this.found(plan, i);
        return plan;
      }
      last = plan;
    }
    return last!;
  }
}
