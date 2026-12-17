// Each step of a guided walk through the live movement boundary (the outline and the collider,
// src/scene-boundary.ts), and what a step the boundary corrects means. Shared by the viewer
// (src/nav/director.ts) and the Node checks (tests/fcnav.test.mjs).
//
// A step the boundary moves by more than CONTACT_M is a contact: the director learns the cells
// there and plans around them (blocked-cells.ts). One exception, the lead-in: a camera can stand
// where the body does not fit (a capture pose or a jump put it against or inside the mesh, or the
// boundary pushed it behind a thin wall, off the floor the planner knows), or where it fits but
// is boxed in: no step of PROBE_M in any of eight directions gets PROBE_MOVES_M far (the boundary
// pushed it out of the mesh into a cranny). From there every step
// is corrected whichever way it goes, so contacts would only teach cells round a spot the route
// does not use, the same route would come back, and the walk would end with "no way". So when a
// walk starts or goes on from such a spot (`begin(stuck)`), its first contact switches the lead-in
// to passing through: the camera follows the walk without the boundary until the body is free on
// the planner's floor again (or LEAD_IN_MAX_M later), and the walk goes on with the boundary as
// usual. A walk that starts free never passes through anything.
//
// Positions are viewer space (y up); `Contact` is floor frame (blocked-cells.ts). three.js-free
// apart from the Vector3-like positions it is given.

import type { Contact } from "./blocked-cells.ts";
import type { Vec2 } from "./kit/navkit.js";

/** A step corrected by more than this (metres, on the floor plan) is a contact. */
export const CONTACT_M = 0.02;
/** The lead-in passes through for at most this far, metres. */
export const LEAD_IN_MAX_M = 3;
/** A body is boxed in when no probe step this long (metres) in eight directions... */
export const PROBE_M = 0.1;
/** ...gets this far (metres). */
export const PROBE_MOVES_M = 0.08;

export interface Point {
  x: number;
  y: number;
  z: number;
  copy(p: Point): Point;
  clone(): Point;
}

export interface WalkGuardSetup {
  /** The live boundary's move (it corrects `position` towards `target`); null moves freely. */
  move(): ((position: Point, target: Point) => void) | null;
  /** True when the body fits at a viewer position (no mesh overlap) on the floor the planner knows. */
  free(position: Point): boolean;
  /** Viewer position -> floor point (metres). */
  toFloor(position: Point): Vec2;
  /** Viewer units per metre. */
  unitsPerMetre(): number;
}

export class WalkGuard {
  /** The last contact (floor frame), taken by `takeContact`. */
  private contact: Contact | null = null;
  /** The lead-in of the walk under way: from a stuck spot, and passing through once it met the boundary. */
  private leadIn: { ghost: boolean; travelledM: number } | null = null;
  private readonly setup: WalkGuardSetup;

  constructor(setup: WalkGuardSetup) {
    this.setup = setup;
  }

  /** A walk starts or goes on from `position`: a lead-in when the body does not fit there or is boxed in. */
  begin(position: Point): void {
    this.contact = null;
    this.leadIn = this.setup.free(position) && !this.boxedIn(position) ? null : { ghost: false, travelledM: 0 };
  }

  /** True when no probe step from `position` in eight directions gets PROBE_MOVES_M far through the boundary. */
  boxedIn(position: Point): boolean {
    const move = this.setup.move();
    if (!move) return false;
    const unit = this.setup.unitsPerMetre();
    for (let k = 0; k < 8; k++) {
      const angle = (k * Math.PI) / 4;
      const probe = position.clone();
      const target = position.clone();
      target.x += Math.cos(angle) * PROBE_M * unit;
      target.z += Math.sin(angle) * PROBE_M * unit;
      move(probe, target);
      if (Math.hypot(probe.x - position.x, probe.z - position.z) >= PROBE_MOVES_M * unit) return false;
    }
    return true;
  }

  /** The walk is over. */
  end(): void {
    this.contact = null;
    this.leadIn = null;
  }

  /** True while the walk passes through on its lead-in. */
  get passingThrough(): boolean {
    return this.leadIn?.ghost === true;
  }

  /** True while the walk is on a lead-in (started where the body does not fit). */
  get inLeadIn(): boolean {
    return this.leadIn !== null;
  }

  /** One step of the walk (FloorWalker.move): false when the boundary corrected it (a contact). */
  step(position: Point, target: Point): boolean {
    const unit = this.setup.unitsPerMetre();
    const leadIn = this.leadIn;
    if (leadIn?.ghost) {
      leadIn.travelledM += Math.hypot(target.x - position.x, target.z - position.z) / unit;
      position.copy(target);
      if (this.setup.free(position) || leadIn.travelledM > LEAD_IN_MAX_M) this.leadIn = null;
      return true;
    }
    const move = this.setup.move();
    if (!move) position.copy(target);
    else move(position, target);
    const free = Math.hypot(position.x - target.x, position.z - target.z) <= CONTACT_M * unit;
    if (!free) this.contact = { at: this.setup.toFloor(position), target: this.setup.toFloor(target) };
    // Free on the planner's floor: the lead-in is over.
    else if (leadIn && this.setup.free(position)) this.leadIn = null;
    return free;
  }

  /**
   * The walk was stopped (FloorWalker.onBlocked). On a lead-in this switches to passing through
   * and returns "pass" (nothing to learn: the walk goes on). Otherwise the contact to learn (null
   * when no step was corrected).
   */
  takeContact(): Contact | "pass" | null {
    const contact = this.contact;
    this.contact = null;
    if (this.leadIn) {
      this.leadIn.ghost = true;
      return "pass";
    }
    return contact;
  }
}
