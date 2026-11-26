// Free-fly collision against the scene's mesh: a sphere that may not pass through walls.
//
// Input: triangles in viewer space (y up) as a flat array of x, y, z triples (three per
// triangle). The mesh is built in the floor frame (z up); `trianglesFromGlb` in mesh.ts turns it
// into viewer space with the bundle's `transforms.viewer_from_floor`.
//
// Method: only near-vertical triangles (walls, door frames, furniture sides) are kept and put in
// a uniform grid over the floor plan. A move is cut into steps of half the sphere radius;
// after each step the sphere is pushed out of every triangle it overlaps (closest point on the
// triangle, push along the line to the sphere centre). Pushing out, instead of cancelling the
// move, makes the camera slide along a wall. Floor and ceiling are a height clamp, not triangles.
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
  /** A triangle counts as wall when |normal.y| is below this (0 = vertical, 1 = flat). */
  wallTilt?: number;
}

const PUSH_ROUNDS = 8;

export class MeshCollider {
  readonly radius: number;
  readonly minY: number;
  readonly maxY: number;
  /** Triangles kept as walls, 9 numbers each. */
  readonly walls: Float32Array;
  private readonly cell: number;
  private readonly x0: number;
  private readonly z0: number;
  private readonly nx: number;
  private readonly nz: number;
  private readonly buckets: Int32Array[] = [];

  constructor(triangles: Float32Array, options: ColliderOptions) {
    this.radius = options.radius;
    this.minY = options.minY;
    this.maxY = options.maxY;
    const tilt = options.wallTilt ?? 0.7;

    const kept: number[] = [];
    for (let t = 0; t + 8 < triangles.length; t += 9) {
      const n = normalOf(triangles, t);
      if (n !== null && Math.abs(n[1]) < tilt) for (let k = 0; k < 9; k++) kept.push(triangles[t + k]);
    }
    this.walls = Float32Array.from(kept);

    this.cell = Math.max(options.radius * 4, 1e-6);
    let lowX = Infinity, lowZ = Infinity, highX = -Infinity, highZ = -Infinity;
    for (let i = 0; i < this.walls.length; i += 3) {
      lowX = Math.min(lowX, this.walls[i]);
      highX = Math.max(highX, this.walls[i]);
      lowZ = Math.min(lowZ, this.walls[i + 2]);
      highZ = Math.max(highZ, this.walls[i + 2]);
    }
    this.x0 = lowX - this.radius;
    this.z0 = lowZ - this.radius;
    this.nx = Math.max(1, Math.ceil((highX + this.radius - this.x0) / this.cell) + 1);
    this.nz = Math.max(1, Math.ceil((highZ + this.radius - this.z0) / this.cell) + 1);

    const lists: number[][] = Array.from({ length: this.nx * this.nz }, () => []);
    for (let t = 0; t < this.walls.length / 9; t++) {
      const o = t * 9;
      const xs = [this.walls[o], this.walls[o + 3], this.walls[o + 6]];
      const zs = [this.walls[o + 2], this.walls[o + 5], this.walls[o + 8]];
      const [c0, c1] = this.range(Math.min(...xs) - this.radius, Math.max(...xs) + this.radius, this.x0, this.nx);
      const [r0, r1] = this.range(Math.min(...zs) - this.radius, Math.max(...zs) + this.radius, this.z0, this.nz);
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) lists[r * this.nx + c].push(t);
    }
    this.buckets = lists.map((list) => Int32Array.from(list));
  }

  private range(low: number, high: number, origin: number, count: number): [number, number] {
    const clamp = (v: number) => Math.min(count - 1, Math.max(0, v));
    return [clamp(Math.floor((low - origin) / this.cell)), clamp(Math.floor((high - origin) / this.cell))];
  }

  private near(x: number, z: number): Int32Array {
    const c = Math.floor((x - this.x0) / this.cell);
    const r = Math.floor((z - this.z0) / this.cell);
    if (c < 0 || r < 0 || c >= this.nx || r >= this.nz) return new Int32Array(0);
    return this.buckets[r * this.nx + c];
  }

  /** Smallest distance from `p` to a wall triangle, or Infinity when none is within a radius. */
  clearance(p: Point3): number {
    let best = Infinity;
    for (const t of this.near(p.x, p.z)) {
      const d = distanceToTriangle(this.walls, t * 9, p.x, p.y, p.z, _closest);
      if (d < best) best = d;
    }
    return best;
  }

  /** True when the sphere at `p` overlaps a wall (by more than `slack`, viewer units). */
  blocked(p: Point3, slack = 1e-4): boolean {
    return this.clearance(p) < this.radius - slack;
  }

  /** Push `p` out of the walls it overlaps. Returns true when it moved. */
  private pushOut(p: Point3): boolean {
    let moved = false;
    for (let round = 0; round < PUSH_ROUNDS; round++) {
      let any = false;
      for (const t of this.near(p.x, p.z)) {
        const d = distanceToTriangle(this.walls, t * 9, p.x, p.y, p.z, _closest);
        if (d >= this.radius || d === 0) continue;
        const k = (this.radius - d) / d;
        p.x += (p.x - _closest.x) * k;
        p.y += (p.y - _closest.y) * k;
        p.z += (p.z - _closest.z) * k;
        any = moved = true;
      }
      if (!any) break;
    }
    return moved;
  }

  /**
   * Move `position` toward `target` without entering a wall. The height is clamped to the floor
   * and ceiling. A move into a wall keeps the part along the wall (the camera slides).
   */
  move(position: Point3, target: Point3): void {
    const dx = target.x - position.x;
    const dz = target.z - position.z;
    const dy = target.y - position.y;
    const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy, dz) / (this.radius * 0.5)));
    const p = { x: position.x, y: position.y, z: position.z };
    for (let i = 0; i < steps; i++) {
      p.x += dx / steps;
      p.y = Math.min(this.maxY, Math.max(this.minY, p.y + dy / steps));
      p.z += dz / steps;
      this.pushOut(p);
      p.y = Math.min(this.maxY, Math.max(this.minY, p.y));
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

const _closest: Point3 = { x: 0, y: 0, z: 0 };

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
