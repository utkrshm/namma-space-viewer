// Line of sight against the scene mesh: a ray test on the triangles of `mesh_web.glb`.
//
// Frames and units: the mesh is in the floor frame (metres, z up, floor at z about 0), the same
// frame as the navigation grid and the POIs. Nothing here touches three.js, so Node tests run
// it on the real mesh.
//
// The triangles are binned on the floor (x, y) in square bins, so a sight line only tests the
// triangles in the bins it crosses. The bins are only an index: every candidate is still tested
// exactly (Moller-Trumbore), so the result is the same as testing all triangles.

export interface Triangles {
  /** Vertex positions, xyz per vertex, metres. */
  positions: Float32Array;
  /** Vertex indices, three per triangle. */
  indices: Uint32Array;
}

export type Vec3 = [number, number, number];

/** Decides whether a mesh triangle (by its centroid) belongs to the target object, which a sight line may end on. */
export type TargetTest = (centroid: Vec3) => boolean;

export interface Hit {
  /** Distance from the sight line's start to the hit, metres. */
  distanceM: number;
  /** Triangle index in the mesh. */
  triangle: number;
}

const COMPONENT_READERS: Record<number, (view: DataView, offset: number) => number> = {
  5120: (view, offset) => view.getInt8(offset),
  5121: (view, offset) => view.getUint8(offset),
  5122: (view, offset) => view.getInt16(offset, true),
  5123: (view, offset) => view.getUint16(offset, true),
  5125: (view, offset) => view.getUint32(offset, true),
  5126: (view, offset) => view.getFloat32(offset, true),
};
const COMPONENT_BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const TYPE_COUNT: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

/**
 * Triangles of a binary glTF (`.glb`) file: every triangle primitive of every mesh, in the
 * coordinates stored in the file. Node transforms are not applied: a mesh node with a transform
 * is refused, so a wrong frame cannot pass silently.
 */
export function parseGlbTriangles(bytes: ArrayBuffer): Triangles {
  const view = new DataView(bytes);
  if (bytes.byteLength < 20 || view.getUint32(0, true) !== 0x46546c67) throw new Error("not a GLB file");
  const jsonLength = view.getUint32(12, true);
  if (view.getUint32(16, true) !== 0x4e4f534a) throw new Error("GLB chunk 0 is not JSON");
  const gltf = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 20, jsonLength)));
  const binStart = 20 + jsonLength + 8;
  const bin = new DataView(bytes, binStart);

  for (const node of gltf.nodes ?? []) {
    if (node.mesh !== undefined && (node.matrix || node.translation || node.rotation || node.scale)) {
      throw new Error("mesh nodes with a transform are not supported");
    }
  }

  // Each accessor is read into a typed array (into `out` from `at`): plain JS arrays stop at 2^27
  // numbers in V8, which a large scene mesh can pass.
  const readAccessor = (index: number, out: Float32Array | Uint32Array, at: number, add = 0): void => {
    const accessor = gltf.accessors[index];
    const bufferView = gltf.bufferViews[accessor.bufferView ?? 0];
    const components = TYPE_COUNT[accessor.type];
    const size = COMPONENT_BYTES[accessor.componentType];
    const stride = bufferView.byteStride ?? components * size;
    const base = (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    const read = COMPONENT_READERS[accessor.componentType];
    for (let i = 0; i < accessor.count; i++) {
      for (let c = 0; c < components; c++) out[at + i * components + c] = read(bin, base + i * stride + c * size) + add;
    }
  };

  const primitives: { position: number; indices?: number; vertices: number }[] = [];
  let vertexTotal = 0;
  let indexTotal = 0;
  for (const mesh of gltf.meshes ?? []) {
    for (const primitive of mesh.primitives) {
      if ((primitive.mode ?? 4) !== 4) continue;
      const vertices = gltf.accessors[primitive.attributes.POSITION].count as number;
      primitives.push({ position: primitive.attributes.POSITION, indices: primitive.indices, vertices });
      vertexTotal += vertices;
      indexTotal += primitive.indices !== undefined ? (gltf.accessors[primitive.indices].count as number) : vertices;
    }
  }
  if (indexTotal === 0) throw new Error("GLB has no triangles");

  const positions = new Float32Array(vertexTotal * 3);
  const indices = new Uint32Array(indexTotal);
  let vertexAt = 0;
  let indexAt = 0;
  for (const primitive of primitives) {
    readAccessor(primitive.position, positions, vertexAt * 3);
    if (primitive.indices !== undefined) {
      readAccessor(primitive.indices, indices, indexAt, vertexAt);
      indexAt += gltf.accessors[primitive.indices].count as number;
    } else {
      for (let i = 0; i < primitive.vertices; i++) indices[indexAt++] = vertexAt + i;
    }
    vertexAt += primitive.vertices;
  }
  return { positions, indices };
}

/** Moller-Trumbore: parameter t in (0, 1) where the segment a -> b (t = 0 at a, 1 at b) hits triangle v0 v1 v2. */
function segmentHit(ax: number, ay: number, az: number, dx: number, dy: number, dz: number, v: Float64Array, o: number): number {
  const e1x = v[o + 3] - v[o], e1y = v[o + 4] - v[o + 1], e1z = v[o + 5] - v[o + 2];
  const e2x = v[o + 6] - v[o], e2y = v[o + 7] - v[o + 1], e2z = v[o + 8] - v[o + 2];
  const hx = dy * e2z - dz * e2y, hy = dz * e2x - dx * e2z, hz = dx * e2y - dy * e2x;
  const det = e1x * hx + e1y * hy + e1z * hz;
  if (Math.abs(det) < 1e-12) return -1;
  const f = 1 / det;
  const sx = ax - v[o], sy = ay - v[o + 1], sz = az - v[o + 2];
  const u = f * (sx * hx + sy * hy + sz * hz);
  if (u < 0 || u > 1) return -1;
  const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
  const w = f * (dx * qx + dy * qy + dz * qz);
  if (w < 0 || u + w > 1) return -1;
  const t = f * (e2x * qx + e2y * qy + e2z * qz);
  return t > 0 && t < 1 ? t : -1;
}

/** Distance from point p to triangle (a, b, c), closest-point method (Ericson, Real-Time Collision Detection). */
function pointTriangleDistance(p: Vec3, v: Float64Array, o: number): number {
  const a = [v[o], v[o + 1], v[o + 2]], b = [v[o + 3], v[o + 4], v[o + 5]], c = [v[o + 6], v[o + 7], v[o + 8]];
  const sub = (x: Vec3, y: number[]): Vec3 => [x[0] - y[0], x[1] - y[1], x[2] - y[2]];
  const dot = (x: Vec3 | number[], y: Vec3 | number[]): number => x[0] * y[0] + x[1] * y[1] + x[2] * y[2];
  const ab = sub(b as Vec3, a), ac = sub(c as Vec3, a), ap = sub(p, a);
  const d1 = dot(ab, ap), d2 = dot(ac, ap);
  let q: number[];
  if (d1 <= 0 && d2 <= 0) q = a;
  else {
    const bp = sub(p, b as number[]), d3 = dot(ab, bp), d4 = dot(ac, bp);
    const cp = sub(p, c as number[]), d5 = dot(ab, cp), d6 = dot(ac, cp);
    const vc = d1 * d4 - d3 * d2, vb = d5 * d2 - d1 * d6, va = d3 * d6 - d5 * d4;
    if (d3 >= 0 && d4 <= d3) q = b;
    else if (vc <= 0 && d1 >= 0 && d3 <= 0) q = a.map((x, i) => x + (d1 / (d1 - d3)) * ab[i]);
    else if (d6 >= 0 && d5 <= d6) q = c;
    else if (vb <= 0 && d2 >= 0 && d6 <= 0) q = a.map((x, i) => x + (d2 / (d2 - d6)) * ac[i]);
    else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
      const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
      q = b.map((x, i) => x + w * (c[i] - b[i]));
    } else {
      const denom = 1 / (va + vb + vc);
      const vv = vb * denom, ww = vc * denom;
      q = a.map((x, i) => x + ab[i] * vv + ac[i] * ww);
    }
  }
  return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
}

/** Triangles of the scene mesh, indexed for sight-line queries on the floor. */
export class SightIndex {
  readonly triangleCount: number;
  /** Triangle corners, nine numbers per triangle, metres. */
  private readonly corners: Float64Array;
  private readonly binM: number;
  private readonly minX: number;
  private readonly minY: number;
  private readonly nx: number;
  private readonly ny: number;
  /** Bin b holds triangles items[offsets[b] .. offsets[b + 1]). */
  private readonly offsets: Uint32Array;
  private readonly items: Uint32Array;
  /** Query stamp per triangle, so a triangle in several bins is tested once per query. */
  private readonly stamp: Uint32Array;
  private query = 0;

  constructor(mesh: Triangles, binM = 0.25) {
    this.binM = binM;
    const count = mesh.indices.length / 3;
    this.triangleCount = count;
    this.corners = new Float64Array(count * 9);
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let t = 0; t < count; t++) {
      for (let k = 0; k < 3; k++) {
        const v = mesh.indices[t * 3 + k] * 3;
        const x = mesh.positions[v], y = mesh.positions[v + 1], z = mesh.positions[v + 2];
        this.corners.set([x, y, z], t * 9 + k * 3);
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
    }
    this.minX = minX;
    this.minY = minY;
    this.nx = Math.max(1, Math.ceil((maxX - minX) / binM) + 1);
    this.ny = Math.max(1, Math.ceil((maxY - minY) / binM) + 1);
    this.stamp = new Uint32Array(count);

    const bins = this.nx * this.ny;
    const counts = new Uint32Array(bins + 1);
    const span = (t: number): [number, number, number, number] => {
      const c = this.corners, o = t * 9;
      const x0 = Math.min(c[o], c[o + 3], c[o + 6]), x1 = Math.max(c[o], c[o + 3], c[o + 6]);
      const y0 = Math.min(c[o + 1], c[o + 4], c[o + 7]), y1 = Math.max(c[o + 1], c[o + 4], c[o + 7]);
      return [this.binX(x0), this.binX(x1), this.binY(y0), this.binY(y1)];
    };
    for (let t = 0; t < count; t++) {
      const [i0, i1, j0, j1] = span(t);
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) counts[j * this.nx + i + 1]++;
    }
    for (let b = 0; b < bins; b++) counts[b + 1] += counts[b];
    const fill = counts.slice(0, bins);
    const items = new Uint32Array(counts[bins]);
    for (let t = 0; t < count; t++) {
      const [i0, i1, j0, j1] = span(t);
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) items[fill[j * this.nx + i]++] = t;
    }
    this.offsets = counts;
    this.items = items;
  }

  private binX(x: number): number {
    return Math.min(this.nx - 1, Math.max(0, Math.floor((x - this.minX) / this.binM)));
  }

  private binY(y: number): number {
    return Math.min(this.ny - 1, Math.max(0, Math.floor((y - this.minY) / this.binM)));
  }

  /**
   * First non-target triangle that a sight line from `a` to `b` (metres, floor frame) passes
   * through, strictly between the ends. `isTarget` marks the surfaces of the object the sight line
   * ends on: they do not block. Hits closer than `endM` to either end are ignored too (the
   * camera's own spot and the target's centre).
   */
  firstBlocker(a: Vec3, b: Vec3, isTarget: TargetTest, endM = 0.05): Hit | null {
    const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
    const length = Math.hypot(dx, dy, dz);
    if (length === 0) return null;
    this.query += 1;
    let best: Hit | null = null;
    this.forEachBin(a[0], a[1], b[0], b[1], (bin) => {
      for (let k = this.offsets[bin]; k < this.offsets[bin + 1]; k++) {
        const t = this.items[k];
        if (this.stamp[t] === this.query) continue;
        this.stamp[t] = this.query;
        const hit = segmentHit(a[0], a[1], a[2], dx, dy, dz, this.corners, t * 9);
        if (hit < 0) continue;
        const distanceM = hit * length;
        if (distanceM < endM || length - distanceM < endM) continue;
        if (best && distanceM >= best.distanceM) continue;
        if (isTarget(this.centroid(t))) continue;
        best = { distanceM, triangle: t };
      }
    });
    return best;
  }

  /**
   * Closest distance (metres) from the sight line to a non-target triangle, sampled every `stepM`
   * along the line; triangles farther than `reachM` from a sample are not looked at, so the value
   * is exact up to `reachM` and `reachM` when nothing is closer.
   */
  clearance(a: Vec3, b: Vec3, isTarget: TargetTest, stepM = 0.02, reachM = 1.0): number {
    const length = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const samples = Math.max(1, Math.ceil(length / stepM));
    let best = reachM;
    for (let s = 0; s <= samples; s++) {
      const f = s / samples;
      const p: Vec3 = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
      this.query += 1;
      const i0 = this.binX(p[0] - reachM), i1 = this.binX(p[0] + reachM);
      const j0 = this.binY(p[1] - reachM), j1 = this.binY(p[1] + reachM);
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          const bin = j * this.nx + i;
          for (let k = this.offsets[bin]; k < this.offsets[bin + 1]; k++) {
            const t = this.items[k];
            if (this.stamp[t] === this.query) continue;
            this.stamp[t] = this.query;
            if (isTarget(this.centroid(t))) continue;
            const d = pointTriangleDistance(p, this.corners, t * 9);
            if (d < best) best = d;
          }
        }
      }
    }
    return best;
  }

  private centroid(t: number): Vec3 {
    const c = this.corners, o = t * 9;
    return [(c[o] + c[o + 3] + c[o + 6]) / 3, (c[o + 1] + c[o + 4] + c[o + 7]) / 3, (c[o + 2] + c[o + 5] + c[o + 8]) / 3];
  }

  /** Visit the bins a segment crosses on the floor (Amanatides and Woo's grid walk). */
  private forEachBin(x0: number, y0: number, x1: number, y1: number, visit: (bin: number) => void): void {
    let i = Math.floor((x0 - this.minX) / this.binM), j = Math.floor((y0 - this.minY) / this.binM);
    const endI = Math.floor((x1 - this.minX) / this.binM), endJ = Math.floor((y1 - this.minY) / this.binM);
    const dx = x1 - x0, dy = y1 - y0;
    const stepI = dx > 0 ? 1 : -1, stepJ = dy > 0 ? 1 : -1;
    const tDeltaX = dx !== 0 ? this.binM / Math.abs(dx) : Infinity;
    const tDeltaY = dy !== 0 ? this.binM / Math.abs(dy) : Infinity;
    let tMaxX = dx !== 0 ? (dx > 0 ? (i + 1) * this.binM + this.minX - x0 : x0 - (i * this.binM + this.minX)) / Math.abs(dx) : Infinity;
    let tMaxY = dy !== 0 ? (dy > 0 ? (j + 1) * this.binM + this.minY - y0 : y0 - (j * this.binM + this.minY)) / Math.abs(dy) : Infinity;
    const steps = Math.abs(endI - i) + Math.abs(endJ - j);
    for (let s = 0; s <= steps; s++) {
      if (i >= 0 && j >= 0 && i < this.nx && j < this.ny) visit(j * this.nx + i);
      if (s === steps) break;
      if (tMaxX < tMaxY) {
        i += stepI;
        tMaxX += tDeltaX;
      } else {
        j += stepJ;
        tMaxY += tDeltaY;
      }
    }
  }
}
