// The guided walk's search for a way, shared by the viewer (src/nav/director.ts) and the Node
// checks (tests/fcnav.test.mjs), so both run the same chain.
//
// What it plans with: the scene's planner (clear-planner.ts: the level-safe tiers first on a scene
// with local floors) less the cells the movement boundary has closed on the way to this
// destination (blocked-cells.ts). What it plans from: the camera's floor point, snapped to the
// floor (`startOf`), and, when that fails or is missing, the nearest free cell within WIDE_SNAP_M.
// What it plans to: the stop of the route already shown (the same final view), or the destination
// afresh (a POI's first spot in view at every view-rule level, then its standing point; a room or a
// plan point as it is). `planExhaustive` is the whole chain; only its failure is ever shown, and
// `explainNoWay` then says why in the scan's terms (no stairs off a level, no floor joining two
// places, or every way closed where the walk was stopped), never "something nearby".
//
// Frames: floor frame, metres; headings are floor-frame radians. No three.js, no DOM.

import { BlockedCells, NO_WAY } from "./blocked-cells.ts";
import type { ClearPlanner } from "./clear-planner.ts";
import type { NavKit, Vec2 } from "./kit/navkit.js";
import { LEVEL_CHANGE_MIN_M, floorOfCell, largestStep } from "./levels.ts";
import type { Plan, PlanFailure, PlanFound } from "./planner.ts";
import type { SightIndex } from "./sight.ts";
import { RELAXED, ViewGoal, type ViewTarget } from "./view-goal.ts";

/** How far from walkable floor the camera may stand and still start a walk, metres. */
export const START_SNAP_M = 1.5;
/** Off the floor by more than START_SNAP_M (against furniture, say), the chain also starts from the nearest free cell this near, metres. */
export const WIDE_SNAP_M = 3;

/** Where a route goes: a floor point, and for a POI with a known position the view of it (view-goal.ts). */
export interface SearchDestination {
  point: Vec2;
  view: ViewTarget | null;
}

export class RouteSearch {
  kit: NavKit;
  /** The scene's planner, without learned cells. */
  base: ClearPlanner;
  /** The scene mesh for sight lines; null plans POIs to their point. */
  sight: SightIndex | null;
  /** Cells the movement boundary closed on the way to this destination. */
  blocked: BlockedCells;
  private detour: { base: ClearPlanner; version: number; planner: ClearPlanner } | null = null;
  /** True once the chain ran with the learned cells forgotten for this destination (`planOrExplain`). */
  private forgotOnce = false;

  // Plain fields, not parameter properties: Node's type stripping (the tests) does not run those.
  constructor(kit: NavKit, base: ClearPlanner, sight: SightIndex | null, blocked: BlockedCells) {
    this.kit = kit;
    this.base = base;
    this.sight = sight;
    this.blocked = blocked;
  }

  /** The planner with the learned cells taken out (the base planner while none are learned). */
  planner(): ClearPlanner {
    const { base, blocked } = this;
    if (blocked.size === 0) return base;
    if (this.detour?.base !== base || this.detour.version !== blocked.version) this.detour = { base, version: blocked.version, planner: base.without(blocked) };
    return this.detour.planner;
  }

  /**
   * Where a route from floor point `here` starts: the nearest walkable floor within START_SNAP_M,
   * or null. On a scene with levels a spot on the planner's own cells (the stairs between two
   * levels, which spacegen's grid leaves out) is used as it is, so the route does not start on
   * the level above or below.
   */
  startOf(here: Vec2): Vec2 | null {
    const planner = this.planner();
    if (planner.levels && planner.walkable(here)) return here;
    return this.kit.nearestWalkable(here, START_SNAP_M)?.xy ?? null;
  }

  /** A route from `from` to the stop of `plan` (the same final view), with the learned cells taken out. */
  planToStop(plan: PlanFound, from: Vec2 | null): Plan {
    if (!from) return startUnwalkable();
    const result = this.planner().plan(from, plan.polyline[plan.polyline.length - 1] as Vec2);
    if (result.found && plan.view) result.view = plan.view;
    return result;
  }

  /**
   * Plan from `from` with the learned cells taken out. A POI with a view target ends at the first
   * spot from which it is in view; anything else ends at the point. `headingRad`: the camera's
   * heading (floor frame), or null.
   */
  planFrom(destination: SearchDestination, from: Vec2, headingRad: number | null, planner: ClearPlanner = this.planner()): Plan {
    const sight = this.sight;
    if (destination.view && sight) {
      return planner.planToView(
        from,
        RELAXED.map((level) => new ViewGoal(sight, destination.view!, level.rules, (xy) => planner.walkable(xy))),
        headingRad,
        destination.point,
        RELAXED.map((level) => level.relaxed),
      );
    }
    return planner.plan(from, destination.point);
  }

  /**
   * Every way to the destination from floor point `here`, with the learned cells taken out: the
   * stop of `previous` (when given), then the destination afresh (every tier, every view-rule
   * level, the standing point); from the nearest walkable floor and, when that is missing or
   * different, from the nearest free cell within WIDE_SNAP_M. The first route found, else the
   * last failure.
   */
  planExhaustive(destination: SearchDestination, previous: PlanFound | null, here: Vec2, headingRad: number | null): Plan {
    const near = this.startOf(here);
    const wide = this.blocked.nearestFree(this.kit.grid, here, WIDE_SNAP_M);
    // An unwalkable start fails with the "not on a walkable spot" message.
    const starts: Vec2[] = [near ?? here];
    if (wide && (!near || Math.hypot(wide[0] - near[0], wide[1] - near[1]) > 1e-6)) starts.push(wide);
    let last: Plan = NO_WAY;
    for (const from of starts) {
      if (previous) {
        const toStop = this.planToStop(previous, from);
        if (toStop.found) return toStop;
        last = toStop;
      }
      const fresh = this.planFrom(destination, from, headingRad);
      if (fresh.found) return fresh;
      last = fresh;
    }
    return last;
  }

  /** A new destination, or none: no cells are known to be blocked. */
  forget(): void {
    this.blocked.clear();
    this.forgotOnce = false;
  }

  /**
   * The whole chain, and when it fails, once per destination the chain again with the learned
   * cells forgotten (they may have been learned while the camera was stuck, or round a door that
   * has since been walked round). A failure comes back with the reason in the scan's terms
   * (`explainNoWay`); `contacts`: how often the scene stopped the walk to this destination.
   */
  planOrExplain(destination: SearchDestination, previous: PlanFound | null, here: Vec2, headingRad: number | null, contacts: number): Plan {
    let result = this.planExhaustive(destination, previous, here, headingRad);
    if (!result.found && this.blocked.size > 0 && !this.forgotOnce) {
      this.forgotOnce = true;
      this.blocked.clear();
      result = this.planExhaustive(destination, previous, here, headingRad);
    }
    if (result.found) return result;
    return { ...result, message: this.explainNoWay(destination, result, here, headingRad, contacts) };
  }

  /**
   * Why the whole chain found no way from `here`, in the scan's terms (a sentence for the visitor).
   * `failure` is the chain's last failure; `contacts`: how many times the walk to this destination
   * was stopped by the scene. Without the learned cells the planner is asked again: if that finds
   * a way, the stops closed it; if that way crosses a drop, the scan has no stairs or ramp; if it
   * finds none, the scan joins the two places with no floor at all.
   */
  explainNoWay(destination: SearchDestination, failure: PlanFailure, here: Vec2, headingRad: number | null, contacts: number): string {
    if (failure.code === "no_view" || failure.code === "goal_unwalkable") return failure.message;
    const kit = this.kit;
    const near = kit.nearestWalkable(here, WIDE_SNAP_M)?.xy ?? null;
    if (!near) return OFF_FLOOR;
    const free = this.planFrom(destination, near, headingRad, this.base);
    const levels = this.base.levels;
    if (free.found) {
      const drop = levels ? largestStep(kit.grid, levels.map.floor, free.polyline) : 0;
      if (free.crossesDrop && drop > 0) {
        return `No stairs or ramp off this level towards that place were found in the scan: the only way down is a drop of ${drop.toFixed(1)} m, which a walk cannot take.`;
      }
      return `Every way to that place in the scan was tried: the scene stopped the walk ${contacts === 1 ? "once" : `${contacts} times`} and no way around those spots is left.`;
    }
    if (levels) {
      const from = floorOfCell(kit.grid, levels.map.floor, near);
      const to = floorOfCell(kit.grid, levels.map.floor, kit.nearestWalkable(destination.point, WIDE_SNAP_M)?.xy ?? destination.point);
      if (Number.isFinite(from) && Number.isFinite(to) && Math.abs(to - from) >= LEVEL_CHANGE_MIN_M) {
        return `No stairs or ramp joining this level and that place (${Math.abs(to - from).toFixed(1)} m ${to > from ? "higher" : "lower"}) were found in the scan.`;
      }
    }
    return "The scan has no walkable floor joining where you stand and that place: no doorway, stairs or passage between them was captured.";
  }
}

const OFF_FLOOR = `You are more than ${WIDE_SNAP_M} m from the scanned floor. Move onto the floor and try again.`;

function startUnwalkable(): PlanFailure {
  return { found: false, code: "start_unwalkable", message: OFF_FLOOR };
}
