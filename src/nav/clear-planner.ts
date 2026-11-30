// Route planning that keeps the walker's clearance (BODY_RADIUS_M, src/body.ts) from the room
// mesh: plans on the grid cells whose body clearance to the mesh is at least that radius
// (mesh-grid.ts), and falls back to spacegen's own grid only where the mesh closes a passage for
// a body that wide (on New Home: the way into Room E). The tier a plan was made on is kept with
// it, so its guided walk stays on the same cells.

import { BODY_RADIUS_M, TURN_RADIUS_M } from "../body.ts";
import type { Grid, GridWalk, NavKit, Vec2, WalkOptions } from "./kit/navkit.js";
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

/** Body clearance (m) to the mesh for every cell of the kit's grid; `triangles` are viewer space. */
export function meshClearanceOfKit(kit: NavKit, triangles: Float32Array): Float32Array {
  const floor = new Float32Array(triangles.length);
  for (let i = 0; i + 2 < triangles.length; i += 3) {
    const f = kit.viewerToFloor([triangles[i], triangles[i + 1], triangles[i + 2]]);
    floor[i] = f[0];
    floor[i + 1] = f[1];
    floor[i + 2] = f[2];
  }
  const eyeM = kit.eyeHeight() / kit.viewerUnitsPerMetre;
  return meshClearanceFromTriangles(kit.grid, floor, [BODY_BAND_LOW_M, eyeM + BODY_ABOVE_EYE_M]);
}

/** The planner the viewer uses: mesh-clear cells first (BODY_RADIUS_M), then the grid as built. */
export function clearPlannerFor(kit: NavKit, clearance: Float32Array | null, radiusM = BODY_RADIUS_M): ClearPlanner {
  return new ClearPlanner(clearance ? [gridWithClearance(kit.grid, clearance, radiusM), kit.grid] : [kit.grid]);
}

export class ClearPlanner {
  private readonly tiers: RoutePlanner[];
  private readonly tierOf = new WeakMap<PlanFound, number>();

  /** `grids`: the grids to try, best first (the mesh-clear grid, then the grid as built). */
  constructor(grids: Grid[]) {
    this.tiers = grids.map((grid) => new RoutePlanner(grid));
  }

  /** Number of tiers (1 when there is no mesh to plan around). */
  get tierCount(): number {
    return this.tiers.length;
  }

  /** The tier a plan was made on: 0 = keeps the body's clearance from the mesh. */
  tierOfPlan(plan: PlanFound): number {
    return this.tierOf.get(plan) ?? this.tiers.length - 1;
  }

  plan(from: Vec2, to: Vec2): Plan {
    return this.first((planner) => planner.plan(from, to));
  }

  /** True when a floor point is on the best tier's cells (where routes keep the body clearance). */
  walkable(xy: Vec2): boolean {
    return this.tiers[0].isWalkable(xy);
  }

  /** How the last view plan ended: tier, rule level and what was relaxed, or the standing point. */
  lastGoal: { tier: number; level: number | null; relaxed: string } | null = null;

  /**
   * A route to a view of a POI. `goals` are the same POI's goal at stricter-to-looser rule levels
   * (view-goal.ts `RELAXED`). Keeping the body's clearance comes first: on each tier, best first,
   * try every level, then the POI's standing point `fallback` (when given); only then the next
   * tier. What was used is kept in `lastGoal` and logged.
   */
  planToView(from: Vec2, goals: ViewGoal[] | ViewGoal, startHeading: number | null = null, fallback: Vec2 | null = null, relaxed: string[] = []): Plan {
    const list = Array.isArray(goals) ? goals : [goals];
    let last: Plan | null = null;
    for (let tier = 0; tier < this.tiers.length; tier++) {
      for (let level = 0; level < list.length; level++) {
        const plan = this.tiers[tier].planToView(from, list[level], startHeading);
        if (plan.found) return this.keep(plan, tier, level, relaxed[level] ?? String(level));
        last = plan;
      }
      if (fallback) {
        const plan = this.tiers[tier].plan(from, fallback);
        if (plan.found) return this.keep(plan, tier, null, "every view rule: the POI's standing point");
        last = plan;
      }
    }
    return last!;
  }

  private keep(plan: PlanFound, tier: number, level: number | null, relaxed: string): Plan {
    this.tierOf.set(plan, tier);
    this.lastGoal = { tier, level, relaxed };
    console.info(`walk to ${plan.view?.poiId ?? "a point"}: ${tier === 0 ? "keeps the body clearance" : "grid as built (clearance relaxed)"}, ${level === null ? "standing point" : `view rule level ${level}`}, relaxed: ${relaxed}`);
    return plan;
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
        this.tierOf.set(plan, i);
        return plan;
      }
      last = plan;
    }
    return last!;
  }
}
