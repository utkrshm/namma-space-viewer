// Cells the movement boundary has shown to be closed although the navigation grid calls them
// walkable, and planning around them.
//
// Routes are planned on the scene's grid (spacegen's occupancy map, less the cells too close to
// the mesh: mesh-grid.ts). The live movement boundary (src/scene-boundary.ts: the building
// outline and the collider) can still stop the body on a cell those call walkable: a door leaf,
// a glass pane, a thin rail. Planning again on the same grid would find the same way, so a
// guided walk that is stopped learns the cells there and plans around them, as many times as it
// takes. A contact teaches the cells within the body's radius of where the body was going, on the
// obstacle's side of where it stopped (it learns a wider circle when that is already known).
// Retrying stops as soon as a contact teaches nothing new, so the loop cannot spin; only then is
// there no way.
//
// The learned cells hold for one destination (src/nav/director.ts forgets them when the
// destination changes or the route is cleared). They are taken out of every planner tier
// (`ClearPlanner.without`), and the cells' clearance distances are measured again so routes keep
// their distance from them too.
//
// Pure logic: a Grid in, a Grid copy out. Frames: floor frame, metres.

import type { Grid, Vec2 } from "./kit/navkit.js";
import { gridWithClearance } from "./mesh-grid.ts";
import type { Plan, PlanFailure, PlanFound } from "./planner.ts";

/** Where the boundary stopped the body (floor frame): where it stands, and where the walk was taking it. */
export interface Contact {
  at: Vec2;
  target: Vec2;
}

/** The learning radius grows to these multiples of the body radius when a smaller circle teaches nothing new. */
const WIDEN = [1, 1.5, 2];

/** What the visitor is told when every way has been tried. */
export const NO_WAY: PlanFailure = {
  found: false,
  code: "disconnected",
  message: "There is no walkable way from here: walls, furniture or a closed passage block every route to that place.",
};

export class BlockedCells {
  private readonly cells = new Set<number>();
  private readonly origin: Vec2;
  private readonly cell: number;
  private readonly nx: number;
  private readonly ny: number;
  private readonly radiusM: number;
  /** Goes up whenever a cell is learned or the cells are forgotten. */
  version = 0;

  /** `grid` gives the cell layout (every planner tier shares it); `radiusM` is the body's radius. */
  constructor(grid: Grid, radiusM: number) {
    this.origin = grid.origin_xy;
    this.cell = grid.cell;
    this.nx = grid.nx;
    this.ny = grid.ny;
    this.radiusM = radiusM;
  }

  /** Number of learned cells. */
  get size(): number {
    return this.cells.size;
  }

  /** True when the cell with row-major index `index` is learned. */
  has(index: number): boolean {
    return this.cells.has(index);
  }

  /** Forget every learned cell. */
  clear(): void {
    if (this.cells.size) this.version += 1;
    this.cells.clear();
  }

  /**
   * Learn a contact: the cells within the body's radius of `target` that lie beyond `at` towards
   * it; when they are all known already, a circle 1.5 and then 2 times as wide. Returns the
   * number of cells learned (0: the contact taught nothing new).
   */
  learn(contact: Contact): number {
    for (const factor of WIDEN) {
      const added = this.mark(contact, this.radiusM * factor);
      if (added) {
        this.version += 1;
        return added;
      }
    }
    return 0;
  }

  private mark({ at, target }: Contact, radiusM: number): number {
    const dx = target[0] - at[0], dy = target[1] - at[1];
    const length = Math.hypot(dx, dy);
    // The obstacle is on the far side of where the body stopped; a contact without a direction marks the whole circle.
    const nx = length > 1e-9 ? dx / length : 0, ny = length > 1e-9 ? dy / length : 0;
    const [ox, oy] = this.origin;
    const r = Math.ceil(radiusM / this.cell) + 1;
    const cx = Math.floor((target[0] - ox) / this.cell), cy = Math.floor((target[1] - oy) / this.cell);
    let added = 0;
    for (let iy = Math.max(0, cy - r); iy <= Math.min(this.ny - 1, cy + r); iy++) {
      for (let ix = Math.max(0, cx - r); ix <= Math.min(this.nx - 1, cx + r); ix++) {
        const px = ox + (ix + 0.5) * this.cell, py = oy + (iy + 0.5) * this.cell;
        if (Math.hypot(px - target[0], py - target[1]) > radiusM) continue;
        if ((px - at[0]) * nx + (py - at[1]) * ny <= 0 && length > 1e-9) continue;
        const index = iy * this.nx + ix;
        if (this.cells.has(index)) continue;
        this.cells.add(index);
        added += 1;
      }
    }
    return added;
  }

  /**
   * `grid` without the learned cells: a copy whose walk mask leaves them out and whose clearance
   * distances are measured again. The grid itself when nothing is learned.
   */
  apply(grid: Grid): Grid {
    if (this.cells.size === 0) return grid;
    const clearance = new Float32Array(grid.nx * grid.ny).fill(Infinity);
    for (const index of this.cells) clearance[index] = 0;
    const out = gridWithClearance(grid, clearance, 1) as Grid & { penalty?: Float32Array };
    // The kit caches the A* clearance penalty on a grid; a copied cache would be the old grid's.
    delete out.penalty;
    return out;
  }

  /** The centre of the walkable, unlearned cell of `grid` nearest to `xy` within `limitM`, or null. */
  nearestFree(grid: Grid, xy: Vec2, limitM: number): Vec2 | null {
    const [ox, oy] = grid.origin_xy;
    const r = Math.ceil(limitM / grid.cell) + 1;
    const cx = Math.floor((xy[0] - ox) / grid.cell), cy = Math.floor((xy[1] - oy) / grid.cell);
    let best: Vec2 | null = null;
    let bestDistance = limitM;
    for (let iy = Math.max(0, cy - r); iy <= Math.min(grid.ny - 1, cy + r); iy++) {
      for (let ix = Math.max(0, cx - r); ix <= Math.min(grid.nx - 1, cx + r); ix++) {
        const index = iy * grid.nx + ix;
        if (!grid.walk[index] || this.cells.has(index)) continue;
        const px = ox + (ix + 0.5) * grid.cell, py = oy + (iy + 0.5) * grid.cell;
        const distance = Math.hypot(px - xy[0], py - xy[1]);
        if (distance <= bestDistance) {
          best = [px, py];
          bestDistance = distance;
        }
      }
    }
    return best;
  }
}

/**
 * One contact on the way: learn it and plan again with everything learned so far (`plan` plans
 * with the learned cells taken out). Null when the contact taught nothing new: planning again
 * would find the same way.
 */
export function replanAfterContact(blocked: BlockedCells, contact: Contact, plan: () => Plan): Plan | null {
  return blocked.learn(contact) > 0 ? plan() : null;
}

/**
 * Plan, follow the route until the boundary stops the body (`contactOn`: the first contact along
 * a route, or null when it is clear), learn, plan again; until a route is clear, no route is
 * left, a contact teaches nothing new or `maxContacts` contacts were learned. The guided walk
 * does the same one contact at a time (src/nav/director.ts); this loop is that walk without the
 * walking, for checks.
 */
export function planAround(blocked: BlockedCells, plan: () => Plan, contactOn: (route: PlanFound) => Contact | null, maxContacts = 64): Plan {
  let result = plan();
  for (let contacts = 0; result.found && contacts < maxContacts; contacts++) {
    const contact = contactOn(result);
    if (!contact) return result;
    const next = replanAfterContact(blocked, contact, plan);
    if (!next) return NO_WAY;
    result = next;
  }
  return result.found ? NO_WAY : result;
}
