// Free-fly collision against the scene's mesh: the camera is a vertical body that may not pass
// through walls, furniture or other objects.
//
// Input: triangles in viewer space (y up) as a flat array of x, y, z triples (three per
// triangle). The mesh is built in the floor frame (z up); `trianglesFromGlb` in mesh.ts turns it
// into viewer space with the bundle's `transforms.viewer_from_floor`.
//
// Body: a vertical capsule of `radius` around the axis from `bodyBottom` above the floor up to
// `bodyTop` above the camera, at the camera's x and z. A table top, a chair back or a wall is hit
// wherever it stands between the floor and the head, so the camera cannot step over furniture.
//
// Method: triangles the body can reach are kept, whatever their tilt, and go into a uniform 2D
// grid over the floor plan (cells of about 0.2 m). A move is cut into steps of half the radius.
// After each step the body is pushed sideways out of every triangle it overlaps: the closest
// points of the body axis and the triangle give the push. Pushing out, instead of cancelling the
// move, makes the camera slide along surfaces. The height is not pushed; it is a clamp between the
// mesh floor and ceiling (`heightLimits`) and between minY and maxY.
//
// Standing on things (a jump, src/controls.ts): `move` can be given the height of the feet. The
// body's lower end then follows the feet (it starts `bodyBottom` above them) instead of the floor,
// so the table or bed under the feet does not push the body away, and the height is left to the
// caller apart from the ceiling. `groundBelow` finds the surface the feet stand on.
//
// Local floors (tiered seating, split levels; `floorAt` in the options, from the bundle's floor
// heights, src/floor-height.ts): "the floor" is then the floor under each place instead of one
// plane at floorY. Triangles are sorted into floor and obstacles against the floor under them,
// the body's lower end and the camera height range follow the floor under the camera, and
// `groundBelow` falls back to it. Without `floorAt` the floor is the plane at floorY everywhere.
// `bodyFloorAt` can give the body its own floor (the scene's walking floor read from the mesh,
// src/nav/clear-planner.ts `walkingFloorOfKit`): the body's lower end and the sorting into floor and
// obstacles then follow it, while the height range and `floorAt` keep the smooth local floor.
//
// No three.js and no DOM here, so Node tests run it on the real mesh.

export interface Point3 {
  x: number;
  y: number;
  z: number;
}

export interface ColliderOptions {
  /** Sphere radius, viewer units. */
  radius: number;
  /** Lowest and highest camera height, viewer units. */
  minY: number;
  maxY: number;
  /** Viewer y of the floor. */
  floorY: number;
  /** The body's lower end is this far above the floor (viewer units). The body's radius reaches below it. */
  bodyBottom: number;
  /** The body's upper end is this far above the camera's current height (viewer units). */
  bodyTop: number;
  /** Viewer units per metre (default 1), for callers that move the body in metres. */
  unitsPerMetre?: number;
  /** Grid cell size, viewer units (default 2 radii: 0.2 m for the 0.1 m body radius). */
  cellSize?: number;
  /** The camera stays this far above the mesh floor under it (viewer units). */
  floorMargin?: number;
  /** The camera stays this far below the mesh ceiling over it (viewer units). */
  ceilingMargin?: number;
  /**
   * Down-facing triangles wholly this far or more above the floor (viewer units) are ceilings:
   * over the camera they only limit its height and do not stop sideways moves. Default: none.
   */
  ceilingAbove?: number;
  /**
   * Viewer y of the floor under viewer (x, z), for floors that are not one plane. minY, maxY,
   * bodyBottom and ceilingAbove are then taken from this floor instead of floorY. Default: floorY.
   */
  floorAt?: (x: number, z: number) => number;
  /**
   * Viewer y of the floor the body stands on under viewer (x, z), for the body's lower end and for
   * what counts as floor (wholly below bodyBottom above it). Default: `floorAt`.
   */
  bodyFloorAt?: (x: number, z: number) => number;
}

/** Height limits at one place, from the mesh surfaces above and below the camera. */
export interface HeightLimits {
  low: number;
  high: number;
  /** False where the mesh has no up-facing surface at or below the camera (limit is minY). */
  hasFloor: boolean;
  /** False where the mesh has no down-facing surface at or above the camera (limit is maxY). */
  hasCeiling: boolean;
}

const PUSH_ROUNDS = 8;
const EMPTY = new Int32Array(0);

/** Triangle indices per grid cell: cell k holds items[start[k]] .. items[start[k + 1] - 1]. */
interface Buckets {
  start: Int32Array;
  items: Int32Array;
}
/** Ternary-search rounds along a segment: (2/3)^40 of the segment length, far below a millimetre. */
const SEARCH_ROUNDS = 40;

export class MeshCollider {
  readonly radius: number;
  readonly minY: number;
  readonly maxY: number;
  readonly floorY: number;
  readonly bodyBottom: number;
  readonly bodyTop: number;
  readonly unitsPerMetre: number;
  /** Viewer y of the feet during a `move` given them (the body's lower end follows), else null. */
  private feet: number | null = null;
  /** Triangles the body can reach, 9 numbers each. */
  readonly triangles: Float32Array;
  private readonly cell: number;
  private readonly x0: number;
  private readonly z0: number;
  private readonly nx: number;
  private readonly nz: number;
  private readonly buckets: Buckets;
  readonly floorMargin: number;
  readonly ceilingMargin: number;
  /** Per wall triangle: its lowest height when it is a ceiling (see ceilingAbove), else -Infinity. */
  private readonly ceilingLow: Float32Array;
    /** Up- and down-facing triangles (|normal.y| >= 0.5) for the floor and ceiling lookup, 9 numbers each. */
  private readonly surfaces: Float32Array;
  /** Per surface triangle: +1 faces up, -1 faces down. */
  private readonly facing: Int8Array;
  private readonly surfaceBuckets: Buckets;
  private readonly floorOf: ((x: number, z: number) => number) | null;
  private readonly bodyFloorOf: ((x: number, z: number) => number) | null;
  /** Height lookups made, and how many found no ceiling (fell back to maxY). */
  lookups = 0;
  noCeiling = 0;

  constructor(triangles: Float32Array, options: ColliderOptions) {
    this.radius = options.radius;
    this.minY = options.minY;
    this.maxY = options.maxY;
    this.floorY = options.floorY;
    this.bodyBottom = options.bodyBottom;
    this.bodyTop = options.bodyTop;
    this.unitsPerMetre = options.unitsPerMetre ?? 1;
    this.floorMargin = options.floorMargin ?? 0;
    this.ceilingMargin = options.ceilingMargin ?? 0;
    this.floorOf = options.floorAt ?? null;
    this.bodyFloorOf = options.bodyFloorAt ?? this.floorOf;

    // Keep a triangle the body can reach. Anything wholly below the body's lower end (bodyBottom
    // above the floor) is floor: the floor is handled by the height limits, and its small bumps
    // must not stop a camera that stands on it. Anything above maxY + bodyTop + radius is out of reach.
    // With local floors, both are measured from the floor under the triangle's centre.
    // Two passes into typed arrays: a plain JS array stops at 2^27 numbers in V8, which the
    // triangles of a large scene pass.
    const count = Math.floor(triangles.length / 9);
    const keep = new Uint8Array(count);
    let keptCount = 0;
    for (let i = 0; i < count; i++) {
      const t = i * 9;
      const low = Math.min(triangles[t + 1], triangles[t + 4], triangles[t + 7]);
      const high = Math.max(triangles[t + 1], triangles[t + 4], triangles[t + 7]);
      const cx = (triangles[t] + triangles[t + 3] + triangles[t + 6]) / 3, cz = (triangles[t + 2] + triangles[t + 5] + triangles[t + 8]) / 3;
      if (high <= this.bodyFloor(cx, cz) + this.bodyBottom || low > this.maxY + this.floorShift(cx, cz) + this.bodyTop + this.radius) continue;
      keep[i] = 1;
      keptCount++;
    }
    this.triangles = new Float32Array(keptCount * 9);
    for (let i = 0, o = 0; i < count; i++) {
      if (!keep[i]) continue;
      this.triangles.set(triangles.subarray(i * 9, i * 9 + 9), o);
      o += 9;
    }
    const walls = this.triangles;
    // Ceilings: down-facing triangles. One wholly above the camera is a ceiling over it; the height
    // limit keeps the camera under it, and the body's top (which reaches above the camera) does not
    // push against it, or a bumpy ceiling would hold the camera still when it rises close to it.
    this.ceilingLow = new Float32Array(walls.length / 9).fill(-Infinity);
    for (let t = 0; t < walls.length / 9; t++) {
      const n = normalOf(walls, t * 9);
      const lowest = Math.min(walls[t * 9 + 1], walls[t * 9 + 4], walls[t * 9 + 7]);
      const floor = this.floorAt((walls[t * 9] + walls[t * 9 + 3] + walls[t * 9 + 6]) / 3, (walls[t * 9 + 2] + walls[t * 9 + 5] + walls[t * 9 + 8]) / 3);
      if (n !== null && n[1] <= -0.5 && lowest >= floor + (options.ceilingAbove ?? Infinity)) this.ceilingLow[t] = Math.min(walls[t * 9 + 1], walls[t * 9 + 4], walls[t * 9 + 7]);
    }

    // Floor and ceiling candidates: every triangle that faces mostly up or down, at any height.
    const facing = new Int8Array(count);
    let surfaceCount = 0;
    for (let i = 0; i < count; i++) {
      const n = normalOf(triangles, i * 9);
      if (n === null || Math.abs(n[1]) < 0.5) continue;
      facing[i] = n[1] > 0 ? 1 : -1;
      surfaceCount++;
    }
    this.surfaces = new Float32Array(surfaceCount * 9);
    this.facing = new Int8Array(surfaceCount);
    for (let i = 0, s = 0; i < count; i++) {
      if (!facing[i]) continue;
      this.surfaces.set(triangles.subarray(i * 9, i * 9 + 9), s * 9);
      this.facing[s++] = facing[i];
    }

    this.cell = Math.max(options.cellSize ?? options.radius * 2, 1e-6);
    let lowX = Infinity, lowZ = Infinity, highX = -Infinity, highZ = -Infinity;
    for (const a of [walls, this.surfaces]) {
      for (let i = 0; i < a.length; i += 3) {
        lowX = Math.min(lowX, a[i]);
        highX = Math.max(highX, a[i]);
        lowZ = Math.min(lowZ, a[i + 2]);
        highZ = Math.max(highZ, a[i + 2]);
      }
    }
    this.x0 = lowX - this.radius;
    this.z0 = lowZ - this.radius;
    this.nx = Math.max(1, Math.ceil((highX + this.radius - this.x0) / this.cell) + 1);
    this.nz = Math.max(1, Math.ceil((highZ + this.radius - this.z0) / this.cell) + 1);

    // Per grid cell, the triangles whose box (grown by the radius for walls) overlaps it.
    this.buckets = this.bucketsOf(walls, this.radius);
    this.surfaceBuckets = this.bucketsOf(this.surfaces, 0);
  }

  /**
   * Triangle lists per grid cell as one flat array with per-cell offsets, built in two passes
   * (count, then fill), so no JS array grows with the triangle count.
   */
  private bucketsOf(a: Float32Array, grow: number): Buckets {
    const cells = this.nx * this.nz;
    const start = new Int32Array(cells + 1);
    const visit = (fill: Int32Array | null, cursor: Int32Array | null) => {
      for (let t = 0; t < a.length / 9; t++) {
        const o = t * 9;
        const [c0, c1] = this.range(Math.min(a[o], a[o + 3], a[o + 6]) - grow, Math.max(a[o], a[o + 3], a[o + 6]) + grow, this.x0, this.nx);
        const [r0, r1] = this.range(Math.min(a[o + 2], a[o + 5], a[o + 8]) - grow, Math.max(a[o + 2], a[o + 5], a[o + 8]) + grow, this.z0, this.nz);
        for (let r = r0; r <= r1; r++) {
          for (let c = c0; c <= c1; c++) {
            const k = r * this.nx + c;
            if (fill && cursor) fill[cursor[k]++] = t;
            else start[k + 1]++;
          }
        }
      }
    };
    visit(null, null);
    for (let k = 0; k < cells; k++) start[k + 1] += start[k];
    const items = new Int32Array(start[cells]);
    visit(items, start.slice(0, cells));
    return { start, items };
  }

  /** Viewer y of the floor under (x, z): the local floor when there is one, else floorY. */
  floorAt(x: number, z: number): number {
    return this.floorOf ? this.floorOf(x, z) : this.floorY;
  }

  /** Viewer y of the floor the body stands on under (x, z): `bodyFloorAt`, else `floorAt`. */
  private bodyFloor(x: number, z: number): number {
    return this.bodyFloorOf ? this.bodyFloorOf(x, z) : this.floorY;
  }

  /** How far the floor under (x, z) is above floorY (0 without local floors). */
  private floorShift(x: number, z: number): number {
    return this.floorOf ? this.floorOf(x, z) - this.floorY : 0;
  }

  private range(low: number, high: number, origin: number, count: number): [number, number] {
    const clamp = (v: number) => Math.min(count - 1, Math.max(0, v));
    return [clamp(Math.floor((low - origin) / this.cell)), clamp(Math.floor((high - origin) / this.cell))];
  }

  private near(x: number, z: number, buckets: Buckets = this.buckets): Int32Array {
    const c = Math.floor((x - this.x0) / this.cell);
    const r = Math.floor((z - this.z0) / this.cell);
    if (c < 0 || r < 0 || c >= this.nx || r >= this.nz) return EMPTY;
    const k = r * this.nx + c;
    return buckets.items.subarray(buckets.start[k], buckets.start[k + 1]);
  }

  /**
   * Lowest and highest camera height at the plan position (x, z) for a camera at height `y`.
   * Floor = highest up-facing mesh surface at or below the camera, plus the floor margin.
   * Ceiling = lowest down-facing mesh surface at or above the camera, minus the ceiling margin.
   * Without a mesh floor the limit is minY; without a mesh ceiling (a hole) it is maxY.
   */
  heightLimits(x: number, y: number, z: number): HeightLimits {
    const tolerance = this.bodyBottom * 0.5; // a surface within 5 cm of the camera counts as at it
    let floor = -Infinity;
    let ceiling = Infinity;
    const a = this.surfaces;
    for (const t of this.near(x, z, this.surfaceBuckets)) {
      const o = t * 9;
      // Barycentric coordinates of (x, z) in the triangle's top-view projection.
      const x0 = a[o], z0 = a[o + 2];
      const e1x = a[o + 3] - x0, e1z = a[o + 5] - z0, e2x = a[o + 6] - x0, e2z = a[o + 8] - z0;
      const det = e1x * e2z - e2x * e1z;
      if (Math.abs(det) < 1e-12) continue;
      const u = ((x - x0) * e2z - e2x * (z - z0)) / det;
      const v = (e1x * (z - z0) - (x - x0) * e1z) / det;
      if (u < 0 || v < 0 || u + v > 1) continue;
      const h = a[o + 1] + u * (a[o + 4] - a[o + 1]) + v * (a[o + 7] - a[o + 1]);
      if (this.facing[t] > 0) {
        if (h <= y + tolerance && h > floor) floor = h;
      } else if (h >= y - tolerance && h < ceiling) {
        ceiling = h;
      }
    }
    this.lookups++;
    const hasFloor = floor > -Infinity;
    const hasCeiling = ceiling < Infinity;
    if (!hasCeiling) this.noCeiling++;
    const shift = this.floorShift(x, z);
    const high = hasCeiling ? Math.min(this.maxY + shift, ceiling - this.ceilingMargin) : this.maxY + shift;
    let low = hasFloor ? floor + this.floorMargin : this.minY + shift;
    if (low > high) low = high; // a gap too tight for both margins: do not go above the ceiling
    return { low, high, hasFloor, hasCeiling };
  }

  /**
   * Viewer y of the highest up-facing mesh surface at the plan position (x, z) that is at or
   * below `y`: what feet at `y` stand on. The floor (`floorAt`) where the mesh has none.
   */
  groundBelow(x: number, y: number, z: number): number {
    let ground = this.floorAt(x, z);
    const a = this.surfaces;
    for (const t of this.near(x, z, this.surfaceBuckets)) {
      if (this.facing[t] <= 0) continue;
      const o = t * 9;
      const x0 = a[o], z0 = a[o + 2];
      const e1x = a[o + 3] - x0, e1z = a[o + 5] - z0, e2x = a[o + 6] - x0, e2z = a[o + 8] - z0;
      const det = e1x * e2z - e2x * e1z;
      if (Math.abs(det) < 1e-12) continue;
      const u = ((x - x0) * e2z - e2x * (z - z0)) / det;
      const v = (e1x * (z - z0) - (x - x0) * e1z) / det;
      if (u < 0 || v < 0 || u + v > 1) continue;
      const h = a[o + 1] + u * (a[o + 4] - a[o + 1]) + v * (a[o + 7] - a[o + 1]);
      if (h <= y && h > ground) ground = h;
    }
    return ground;
  }

  /** Alias of `triangles`, for callers that still say walls. */
  get walls(): Float32Array {
    return this.triangles;
  }

  /**
   * The body's lower end (viewer y): bodyBottom above the floor, or, while standing on something
   * (`feet` set), bodyBottom plus a radius above the feet, so the capsule's lowest point is
   * bodyBottom above them: anything lower (a step, a rug) is stepped over, not pushed against.
   */
  private bottomY(x: number, z: number): number {
    const onFloor = this.bodyFloor(x, z) + this.bodyBottom;
    return this.feet === null ? onFloor : Math.max(onFloor, this.feet + this.bodyBottom + this.radius);
  }

  /** True when triangle `t`'s box comes within `reach` of the body axis at (x, z), from yLow to yHigh. */
  private inReach(t: number, x: number, z: number, yLow: number, yHigh: number, reach: number): boolean {
    const a = this.triangles;
    const o = t * 9;
    const dx = Math.max(0, Math.min(a[o], a[o + 3], a[o + 6]) - x, x - Math.max(a[o], a[o + 3], a[o + 6]));
    const dz = Math.max(0, Math.min(a[o + 2], a[o + 5], a[o + 8]) - z, z - Math.max(a[o + 2], a[o + 5], a[o + 8]));
    const dy = Math.max(0, Math.min(a[o + 1], a[o + 4], a[o + 7]) - yHigh, yLow - Math.max(a[o + 1], a[o + 4], a[o + 7]));
    return Math.hypot(dx, dy, dz) <= reach;
  }

  /** Smallest distance from the body at `p` to a mesh triangle, or Infinity when none is within a radius. */
  clearance(p: Point3): number {
    let best = Infinity;
    const top = p.y + this.bodyTop;
    const bottom = this.bottomY(p.x, p.z);
    for (const t of this.near(p.x, p.z)) {
      if (this.ceilingLow[t] >= p.y) continue; // a ceiling over the camera: the height limit handles it
      if (!this.inReach(t, p.x, p.z, bottom, top, this.radius)) continue;
      _bodyEnd0.x = p.x; _bodyEnd0.y = bottom; _bodyEnd0.z = p.z;
      _bodyEnd1.x = p.x; _bodyEnd1.y = top; _bodyEnd1.z = p.z;
      const d = distanceSegmentToTriangle(this.triangles, t * 9, _bodyEnd0, _bodyEnd1, _bodyPoint, _touch);
      if (d < best) best = d;
    }
    return best;
  }

  /** True when the body at `p` overlaps a mesh triangle (by more than `slack`, viewer units). */
  blocked(p: Point3, slack = 1e-4): boolean {
    return this.clearance(p) < this.radius - slack;
  }

  /**
   * Push the body at `p` sideways out of the triangles it overlaps. Returns true when it moved.
   * The push is horizontal: the height is set by the floor and ceiling limits, not here.
   */
  private pushOut(p: Point3): boolean {
    let moved = false;
    for (let round = 0; round < PUSH_ROUNDS; round++) {
      let any = false;
      const bottom = this.bottomY(p.x, p.z);
      for (const t of this.near(p.x, p.z)) {
        const top = p.y + this.bodyTop;
        if (this.ceilingLow[t] >= p.y) continue; // a ceiling over the camera: the height limit handles it
        if (!this.inReach(t, p.x, p.z, bottom, top, this.radius)) continue;
        _bodyEnd0.x = p.x; _bodyEnd0.y = bottom; _bodyEnd0.z = p.z;
        _bodyEnd1.x = p.x; _bodyEnd1.y = top; _bodyEnd1.z = p.z;
        const d = distanceSegmentToTriangle(this.triangles, t * 9, _bodyEnd0, _bodyEnd1, _bodyPoint, _touch);
        // d = 0: the body already stands inside the triangle; there is no direction to push in.
        if (d >= this.radius || d === 0) continue;
        const k = (this.radius - d) / d;
        p.x += (_bodyPoint.x - _touch.x) * k;
        p.z += (_bodyPoint.z - _touch.z) * k;
        any = moved = true;
      }
      if (!any) break;
    }
    return moved;
  }

  /**
   * Move `position` toward `target` without entering a wall. The height is clamped to the floor
   * and ceiling. A move into a wall keeps the part along the wall (the camera slides).
   *
   * With `feetY` (viewer y of the feet), the body stands on whatever is under the feet: its lower
   * end follows them, and only the ceiling limits the height (the caller keeps the feet on the
   * ground, see `groundBelow`).
   */
  move(position: Point3, target: Point3, feetY?: number): void {
    this.feet = feetY ?? null;
    try {
      this.moveBody(position, target);
    } finally {
      this.feet = null;
    }
  }

  private moveBody(position: Point3, target: Point3): void {
    const dx = target.x - position.x;
    const dz = target.z - position.z;
    const dy = target.y - position.y;
    const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy, dz) / (this.radius * 0.5)));
    const p = { x: position.x, y: position.y, z: position.z };
    // A start inside geometry (a camera placed by a fly-to or a walk) is pushed out first.
    this.pushOut(p);
    for (let i = 0; i < steps; i++) {
      const last = { x: p.x, y: p.y, z: p.z };
      p.x += dx / steps;
      const before = p.y;
      p.y += dy / steps;
      p.z += dz / steps;
      this.pushOut(p);
      const limits = this.heightLimits(p.x, p.y, p.z);
      // Rising to a floor limit (the ground under the camera went up, e.g. a raised step) is gradual,
      // one sub-step at a time, so it cannot jump through geometry above. The ceiling limit is immediate.
      if (this.feet === null && p.y < limits.low) p.y = Math.min(limits.low, Math.max(p.y, before) + this.radius * 0.5);
      p.y = Math.min(limits.high, p.y);
      // The body's top follows the camera (bodyTop above it), so a height change can carry it into
      // a beam, a shelf or a lamp the push does not see as a wall. Refuse such a step: first its
      // height part, then the whole step.
      if (this.blocked(p, 0.002) && !this.blocked(last, 0.002)) {
        p.y = last.y;
        if (this.blocked(p, 0.002)) {
          p.x = last.x;
          p.z = last.z;
        }
      }
    }
    position.x = p.x;
    position.y = p.y;
    position.z = p.z;
  }

  /** Free fly has no top-view outline now; a minimap jump goes where it was clicked. */
  nearest(x: number, z: number): { x: number; z: number } {
    return { x, z };
  }
}

// ── Geometry ───────────────────────────────────────────────────────────

// Scratch points, so the per-step loops do not allocate.
const _bodyEnd0: Point3 = { x: 0, y: 0, z: 0 };
const _bodyEnd1: Point3 = { x: 0, y: 0, z: 0 };
const _bodyPoint: Point3 = { x: 0, y: 0, z: 0 };
const _touch: Point3 = { x: 0, y: 0, z: 0 };
const _probe: Point3 = { x: 0, y: 0, z: 0 };
const _probeTriangle: Point3 = { x: 0, y: 0, z: 0 };

function normalOf(a: Float32Array, o: number): [number, number, number] | null {
  const ux = a[o + 3] - a[o], uy = a[o + 4] - a[o + 1], uz = a[o + 5] - a[o + 2];
  const vx = a[o + 6] - a[o], vy = a[o + 7] - a[o + 1], vz = a[o + 8] - a[o + 2];
  const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
  const length = Math.hypot(nx, ny, nz);
  return length < 1e-12 ? null : [nx / length, ny / length, nz / length];
}

/** Distance from (px, py, pz) to the triangle at `a[o..o+9]`; the closest point goes to `out`. */
export function distanceToTriangle(a: Float32Array, o: number, px: number, py: number, pz: number, out: Point3): number {
  // Closest point on a triangle (Ericson, Real-Time Collision Detection, 5.1.5).
  const ax = a[o], ay = a[o + 1], az = a[o + 2];
  const bx = a[o + 3], by = a[o + 4], bz = a[o + 5];
  const cx = a[o + 6], cy = a[o + 7], cz = a[o + 8];
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  let u: number, v: number, w: number;

  const set = (s: number, t: number, r: number) => {
    out.x = s * ax + t * bx + r * cx;
    out.y = s * ay + t * by + r * cy;
    out.z = s * az + t * bz + r * cz;
  };
  if (d1 <= 0 && d2 <= 0) {
    set(1, 0, 0);
  } else {
    const bpx = px - bx, bpy = py - by, bpz = pz - bz;
    const d3 = abx * bpx + aby * bpy + abz * bpz;
    const d4 = acx * bpx + acy * bpy + acz * bpz;
    const vc = d1 * d4 - d3 * d2;
    const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
    const d5 = abx * cpx + aby * cpy + abz * cpz;
    const d6 = acx * cpx + acy * cpy + acz * cpz;
    const vb = d5 * d2 - d1 * d6;
    const va = d3 * d6 - d5 * d4;
    if (d3 >= 0 && d4 <= d3) {
      set(0, 1, 0);
    } else if (vc <= 0 && d1 >= 0 && d3 <= 0) {
      v = d1 / (d1 - d3);
      set(1 - v, v, 0);
    } else if (d6 >= 0 && d5 <= d6) {
      set(0, 0, 1);
    } else if (vb <= 0 && d2 >= 0 && d6 <= 0) {
      w = d2 / (d2 - d6);
      set(1 - w, 0, w);
    } else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
      w = (d4 - d3) / (d4 - d3 + (d5 - d6));
      set(0, 1 - w, w);
    } else {
      const denom = 1 / (va + vb + vc);
      v = vb * denom;
      w = vc * denom;
      u = 1 - v - w;
      set(u, v, w);
    }
  }
  return Math.hypot(px - out.x, py - out.y, pz - out.z);
}

/**
 * Distance from the segment A..B to the triangle at `a[o..o+9]`. The closest point on the segment
 * goes to `segOut`, the closest point on the triangle to `triOut`. Along the segment the distance
 * to a triangle is a convex function, so a ternary search finds its minimum (no edge cases for
 * segments parallel to a wall).
 */
export function distanceSegmentToTriangle(a: Float32Array, o: number, A: Point3, B: Point3, segOut: Point3, triOut: Point3): number {
  const at = (s: number, out: Point3): number => {
    out.x = A.x + (B.x - A.x) * s;
    out.y = A.y + (B.y - A.y) * s;
    out.z = A.z + (B.z - A.z) * s;
    return distanceToTriangle(a, o, out.x, out.y, out.z, _probeTriangle);
  };
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < SEARCH_ROUNDS; i++) {
    const m1 = lo + (hi - lo) / 3;
    const m2 = hi - (hi - lo) / 3;
    if (at(m1, _probe) <= at(m2, _probe)) hi = m2;
    else lo = m1;
  }
  // The minimum can sit at an end of the segment, which the search only approaches.
  let s = (lo + hi) / 2;
  if (at(0, _probe) < at(s, _probe)) s = 0;
  if (at(1, _probe) < at(s, _probe)) s = 1;
  at(s, segOut);
  return distanceToTriangle(a, o, segOut.x, segOut.y, segOut.z, triOut);
}

/** True when the segment from `p` to `q` passes through the triangle at `a[o..o+9]` (Moller-Trumbore). */
export function segmentHitsTriangle(a: Float32Array, o: number, p: Point3, q: Point3): boolean {
  const ex1 = a[o + 3] - a[o], ey1 = a[o + 4] - a[o + 1], ez1 = a[o + 5] - a[o + 2];
  const ex2 = a[o + 6] - a[o], ey2 = a[o + 7] - a[o + 1], ez2 = a[o + 8] - a[o + 2];
  const dx = q.x - p.x, dy = q.y - p.y, dz = q.z - p.z;
  const hx = dy * ez2 - dz * ey2, hy = dz * ex2 - dx * ez2, hz = dx * ey2 - dy * ex2;
  const det = ex1 * hx + ey1 * hy + ez1 * hz;
  if (Math.abs(det) < 1e-14) return false;
  const inv = 1 / det;
  const sx = p.x - a[o], sy = p.y - a[o + 1], sz = p.z - a[o + 2];
  const u = inv * (sx * hx + sy * hy + sz * hz);
  if (u < 0 || u > 1) return false;
  const qx = sy * ez1 - sz * ey1, qy = sz * ex1 - sx * ez1, qz = sx * ey1 - sy * ex1;
  const v = inv * (dx * qx + dy * qy + dz * qz);
  if (v < 0 || u + v > 1) return false;
  const t = inv * (ex2 * qx + ey2 * qy + ez2 * qz);
  return t >= 0 && t <= 1;
}
