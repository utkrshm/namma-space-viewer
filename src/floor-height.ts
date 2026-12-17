// Local floor heights for scenes whose floor is not one plane (tiered seating, split levels).
//
// Source: the nav bundle's `grid.floor` (pipeline: src/bundle/geometry.py `floor_record`):
// int16 centimetres of floor-frame z (metres, z up), little-endian, base64, one value per grid
// cell, row-major like `clear_b64` (row = floor y, column = floor x, cell centres at
// origin_xy + (i + 0.5) * cell). The pipeline smooths it (`smoothing_m`), so tier steps read as a
// slope. Every cell has a value (cells without a measured floor take the nearest measured one).
//
// Users: the collider measures obstacles, the body and the camera height limits from it
// (src/rooms/collision.ts `floorAt`), and free fly keeps the camera's height above it while
// walking (src/controls.ts), so walking up the tiers climbs diagonally. Guided walks
// (src/nav/floor-walker.ts), plan jumps (src/main.ts)
// and the outline boundary's height range (src/walkable.ts) also stand on it. Scenes whose
// capture drifted in height (SJT) use it for a floor that rises slowly across the map.
// Scenes without `grid.floor` keep the single floor plane (floor frame z = 0).

/** The nav bundle's `grid.floor` record. */
export interface FloorRecord {
  units: string;
  encoding: "int16-le-base64";
  smoothing_m: number;
  b64: string;
}

interface GridShape {
  origin_xy: [number, number] | number[];
  cell: number;
  nx: number;
  ny: number;
  floor?: FloorRecord;
}

interface FloorFrames {
  floorToViewer(p: number[]): number[];
  viewerToFloor(p: number[]): number[];
}

/**
 * Lowest raised edge the body steps up without being stopped, metres, on scenes with local floors
 * (the collider's lower body end sits this far above the walking floor; its radius reaches a
 * little lower). Measured on Final capture's seating: tier risers 0.15 to 0.5 m, seat cushions
 * 0.38 to 0.5 m above the tread in front of them, armrests and seat ends 0.43 to 0.56 m above the
 * aisle steps beside them, the backs of the row in front 0.4 to 0.6 m above a tread. All of those
 * stopped a body that started at 0.35 m. A row's own seat backs (0.8 to 1.0 m above its tread),
 * walls and Auditorium's stage edge (0.8 to 0.9 m) still stop it.
 */
export const LOCAL_FLOOR_STEP_M = 0.7;

/** What `FloorHeights.ofKit` needs of a nav kit (src/nav/kit/navkit.js). */
interface KitShape {
  bundle: { grid: GridShape };
  frames: FloorFrames;
}

const kitCache = new WeakMap<object, FloorHeights | null>();

export class FloorHeights {
  private readonly metres: Float32Array;
  private readonly grid: GridShape;
  private readonly frames: FloorFrames;

  // Plain fields, not parameter properties: Node's type stripping (the tests) does not run those.
  private constructor(metres: Float32Array, grid: GridShape, frames: FloorFrames) {
    this.metres = metres;
    this.grid = grid;
    this.frames = frames;
  }

  /** The scene's floor heights, or null when the bundle has none (one floor plane). */
  static fromGrid(grid: GridShape, frames: FloorFrames): FloorHeights | null {
    const record = grid.floor;
    if (!record) return null;
    if (record.encoding !== "int16-le-base64") throw new Error(`unknown floor encoding ${record.encoding}`);
    const bytes = Uint8Array.from(atob(record.b64), (c) => c.charCodeAt(0));
    if (bytes.length !== grid.nx * grid.ny * 2) throw new Error("floor heights do not match the grid size");
    const view = new DataView(bytes.buffer);
    const metres = new Float32Array(grid.nx * grid.ny);
    for (let i = 0; i < metres.length; i++) metres[i] = view.getInt16(i * 2, true) / 100;
    return new FloorHeights(metres, grid, frames);
  }

  /** Floor heights from metres per grid cell (row-major like the grid), e.g. the walking floor read from the mesh. */
  static fromMetres(metres: Float32Array, grid: GridShape, frames: FloorFrames): FloorHeights {
    if (metres.length !== grid.nx * grid.ny) throw new Error("floor heights do not match the grid size");
    return new FloorHeights(metres, grid, frames);
  }

  /** The floor heights of a nav kit's bundle (built once per bundle grid), or null for one floor plane. */
  static ofKit(kit: KitShape | null | undefined): FloorHeights | null {
    if (!kit) return null;
    const grid = kit.bundle.grid as object;
    if (!kitCache.has(grid)) kitCache.set(grid, FloorHeights.fromGrid(kit.bundle.grid, kit.frames));
    return kitCache.get(grid) ?? null;
  }

  /** Floor height (floor-frame z, metres) at floor point (x, y), bilinear between cell centres. */
  metresAt(x: number, y: number): number {
    const { origin_xy, cell, nx, ny } = this.grid;
    const fx = Math.min(nx - 1, Math.max(0, (x - origin_xy[0]) / cell - 0.5));
    const fy = Math.min(ny - 1, Math.max(0, (y - origin_xy[1]) / cell - 0.5));
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    const x1 = Math.min(nx - 1, x0 + 1), y1 = Math.min(ny - 1, y0 + 1);
    const ax = fx - x0, ay = fy - y0;
    const m = this.metres;
    const low = m[y0 * nx + x0] * (1 - ax) + m[y0 * nx + x1] * ax;
    const high = m[y1 * nx + x0] * (1 - ax) + m[y1 * nx + x1] * ax;
    return low * (1 - ay) + high * ay;
  }

  /** Viewer y of the floor under viewer point (x, z). */
  viewerY(x: number, z: number): number {
    const [fx, fy] = this.frames.viewerToFloor([x, 0, z]);
    return this.frames.floorToViewer([fx, fy, this.metresAt(fx, fy)])[1];
  }
}

/** Floor-frame z (metres) of the floor under floor point (x, y): the local floor, or 0 (one floor plane). */
export function floorMetresAt(kit: KitShape | null | undefined, x: number, y: number): number {
  return FloorHeights.ofKit(kit)?.metresAt(x, y) ?? 0;
}
