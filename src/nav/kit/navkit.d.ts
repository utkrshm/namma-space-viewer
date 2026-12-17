// Types of navkit.js (see the comments there for frames and units).

/** Floor point: x, y in metres on the floor. */
export type Vec2 = [number, number];
/** Floor [x, y, z] in metres (z up, floor z = 0), world units, or viewer space (y up). */
export type Vec3 = [number, number, number];
/** Row-major 4x4 matrix as 16 numbers (the viewer's `meta.viewer_from_world`). */
export type Matrix16 = number[];

export const VERSION: 1;

export interface GridRecord {
  origin_xy: Vec2;
  cell: number;
  ny: number;
  nx: number;
  params: { snap_limit: number; clearance_weight: number; clearance_preferred: number };
  encoding?: "rle-base64" | "base64";
  clear_b64?: string;
  clear?: Uint8Array;
  walk?: Uint8Array;
  /** Local floor heights (tiered scenes), src/floor-height.ts. */
  floor?: { units: string; encoding: "int16-le-base64"; smoothing_m: number; b64: string };
}

export interface Grid {
  origin_xy: Vec2;
  cell: number;
  ny: number;
  nx: number;
  params: GridRecord["params"];
  /** 1 where walkable, row-major [iy * nx + ix], row 0 = smallest y. */
  walk: Uint8Array;
  /** Clearance in cells (0 = not walkable). */
  clear: Uint8Array;
}

export interface StandingPoint { xy_m: Vec2; distance_m?: number | null }

export interface Poi {
  id: string;
  label: string;
  category: string | null;
  aliases: string[];
  hints: string[];
  kind: "object" | "manual";
  confidence: number;
  room: string | null;
  centre_m: [number, number, number];
  box: { centre_m?: Vec3; size_m?: Vec3; yaw_rad?: number; footprint_m?: Vec2[] };
  standing_point: StandingPoint | null;
  view: { position_m: Vec3; look_at_m: Vec3 } | null;
  /** Path relative to the bundle's folder. */
  thumbnail: string | null;
  route_from_start: { found: boolean; length_m?: number; reason?: string } | null;
}

export interface Room {
  id: string;
  label: string;
  aliases: string[];
  confidence: number;
  polygon_m: Vec2[];
  area_m2: number;
  centre_m: Vec2;
  standing_point: { xy_m: Vec2 } | null;
  route_from_start: { found: boolean; length_m?: number; reason?: string } | null;
  pois: string[];
}

export interface SearchDoc {
  id: string;
  type: "poi" | "room";
  label: string;
  tokens: Record<string, string[]>;
  xy: Vec2;
  room: string | null;
  confidence: number;
  polygon?: Vec2[];
}

export interface Transforms {
  world_to_floor: { rotation: number[][]; origin: Vec3; metres_per_unit: number; formula?: string };
  viewer_from_world: Matrix16 | null;
  viewer_from_world_source?: string;
  viewer_fallback?: { metres_per_viewer_unit: number };
  eye_height_m?: number;
}

export interface NavBundle {
  schema: "spacegen.nav_bundle";
  version: 1;
  run: string;
  units: Record<string, string>;
  grid: GridRecord;
  transforms: Transforms;
  start_xy_m: Vec2;
  camera_path_xy_m: Vec2[];
  pois: Poi[];
  rooms: Room[];
  search: { docs: SearchDoc[] };
  provenance: Record<string, unknown>;
}

export interface SearchHit { id: string; type: "poi" | "room"; label: string; score: number; unmatched: string[] }
export interface SceneSearchHit extends SearchHit { item: Poi | Room }

export interface RouteStep { go_m: number; turn: "left" | "right" | "arrive"; turn_deg: number; text: string }

export type RouteFailure = {
  found: false;
  code: "start_unwalkable" | "goal_unwalkable" | "disconnected" | "no_standing_point";
  reason: string;
};

export interface RouteFound {
  found: true;
  /** Floor points [x, y], metres, from the snapped start to the snapped goal. */
  polyline: Vec2[];
  length_m: number;
  steps: RouteStep[];
  /** [iy, ix] of the snapped ends. */
  start_cell: [number, number];
  goal_cell: [number, number];
}

export interface NavRouteFound extends RouteFound {
  /** Requested ends (floor points). */
  from: Vec2;
  to: Vec2;
  /** `polyline` at floor level in viewer space. */
  polylineViewer: Vec3[];
  length_viewer: number;
}

export type GridRoute = RouteFound | RouteFailure;
export type NavRoute = NavRouteFound | RouteFailure;

/** A place: floor point, POI or room object, its id (uses its standing point), or a viewer-space point. */
export type Place = Vec2 | Poi | Room | string | { viewer: Vec3 };

export type PickResult =
  | { type: "poi"; poi: Poi; room: Room | null; distance_m: number }
  | { type: "room"; room: Room }
  | null;

export interface FlyToResult {
  /** Viewer space, at eye height. */
  position: Vec3;
  lookAt: Vec3;
  /** Radians, FlyControls convention: forward = (-sin yaw cos pitch, sin pitch, -cos yaw cos pitch). */
  yaw: number;
  pitch: number;
  standing_xy: Vec2 | null;
}

export interface WalkOptions {
  /** Walking speed, m/s (1.2). */
  speed?: number;
  /** Start and stop acceleration, m/s^2 (1.0). */
  accel?: number;
  /** Largest corner rounding, metres (0.6). */
  cornerRadius?: number;
  /** The camera looks at the path this far ahead, metres (0.8). */
  lookAhead?: number;
  /** Largest heading change, rad/s (2.2). */
  turnRate?: number;
  /** Floor-frame heading (radians, 0 = +x, counter-clockwise) at t = 0; default: first leg. */
  startHeading?: number;
  /** The camera's current viewer yaw (FlyControls convention); used instead of startHeading by `NavKit.walk`. */
  startYaw?: number;
}

export interface WalkState {
  t: number;
  done: boolean;
  /** Distance walked, metres. */
  s_m: number;
  /** Floor position, metres. */
  xy: Vec2;
  /** Floor-frame heading, radians. */
  heading: number;
}

export interface GridWalk {
  duration_s: number;
  length_m: number;
  /** Smoothed floor polyline, all on walkable cells. */
  path: Vec2[];
  at(t: number): WalkState;
}

export interface ViewerWalkState extends WalkState {
  /** Viewer space at eye height. */
  position: Vec3;
  yaw: number;
  pitch: number;
  lookAt: Vec3;
}

export interface ViewerWalk extends Omit<GridWalk, "at"> {
  at(t: number): ViewerWalkState;
}

export interface Frames {
  floorToWorld(p: number[]): Vec3;
  worldToFloor(p: number[]): Vec3;
  floorToViewer(p: number[]): Vec3;
  viewerToFloor(p: number[]): Vec3;
  worldToViewer(p: number[]): Vec3;
  viewerToWorld(p: number[]): Vec3;
  /** True when a real viewer_from_world matrix is in use. */
  exact: boolean;
}

export interface NavKitOptions {
  /** Row-major 4x4 from the viewer's meta.json; takes precedence over the bundle's copy. */
  viewerFromWorld?: Matrix16 | null;
  /** Folder URL prefix for thumbnails. */
  baseUrl?: string;
  /** Eye height in metres (1.5). */
  eyeHeightM?: number;
  /** Eye height in viewer units; overrides eyeHeightM. */
  eyeHeightViewer?: number | null;
  /** Used by loadBundle. */
  fetch?: typeof fetch;
}

// -- pure functions ---------------------------------------------------------------------
export function normalise(text: string): string[];
export function distanceToPolygon(p: Vec2, poly: Vec2[]): number;
export function search(index: SearchDoc[], query: string, k?: number): SearchHit[];
export function makeGrid(record: GridRecord): Grid;
export function cellOf(g: Grid, x: number, y: number): [number, number];
export function centreOf(g: Grid, iy: number, ix: number): Vec2;
export function isWalkable(g: Grid, x: number, y: number): boolean;
export function snap(g: Grid, x: number, y: number, limit?: number | null): [number, number] | null;
export function turnSteps(poly: Vec2[], minTurnDeg?: number): RouteStep[];
export function route(g: Grid, start: Vec2, goal: Vec2): GridRoute;
export function roomAt(rooms: Room[], xy: Vec2): Room | null;
export function clampMove(g: Grid, from: Vec2, to: Vec2, snapLimit?: number): { xy: Vec2; blocked: boolean; snapped: boolean };
/** Line-of-sight smoothing of a cell path [[iy, ix], ...] on a grid (the planner's own rule). */
export function smoothCells(g: Grid, cells: Array<[number, number]>): Array<[number, number]>;
/** True when the straight segment between two cells [iy, ix] lies on walkable cells. */
export function cellsSegmentFree(g: Grid, a: [number, number], b: [number, number]): boolean;
export function roundCorners(g: Grid, poly: Vec2[], radius?: number): Vec2[];
export function createWalk(g: Grid, routeResult: RouteFound, options?: WalkOptions): GridWalk;
export function makeFrames(transforms: Transforms, viewerFromWorld?: Matrix16 | null): Frames;

export class NavKit {
  constructor(bundle: NavBundle, options?: NavKitOptions);
  bundle: NavBundle;
  baseUrl: string;
  grid: Grid;
  pois: Poi[];
  rooms: Room[];
  index: SearchDoc[];
  start_xy_m: Vec2;
  frames: Frames;
  exactViewerSpace: boolean;
  byId: Map<string, Poi | Room>;
  eyeHeightM: number;
  eyeHeightViewer: number | null;
  /** Viewer units per metre along the floor. */
  viewerUnitsPerMetre: number;

  floorToWorld(p: number[]): Vec3;
  worldToFloor(p: number[]): Vec3;
  floorToViewer(p: number[]): Vec3;
  viewerToFloor(p: number[]): Vec3;
  worldToViewer(p: number[]): Vec3;
  viewerToWorld(p: number[]): Vec3;
  eyeHeight(): number;
  floorFromViewerPoint(p: number[]): Vec2;
  floorFromRay(origin: number[], direction: number[], heightM?: number): Vec2 | null;
  planAffine(): [number, number, number, number, number, number];

  get(id: string): Poi | Room | null;
  search(query: string, k?: number): SceneSearchHit[];
  roomAt(xy: Vec2): Room | null;
  pick(xy: Vec2, toleranceM?: number): PickResult;
  thumbnailUrl(poi: Poi): string | null;

  nearestWalkable(xy: Vec2, limitM?: number | null): { xy: Vec2; cell: [number, number]; distance_m: number } | null;
  isWalkable(xy: Vec2): boolean;
  resolvePoint(place: Place): Vec2 | null;
  route(from: Place, to: Place): NavRoute;
  clampMove(from: Vec2, to: Vec2, snapLimitM?: number): { xy: Vec2; blocked: boolean; snapped: boolean };
  clampMoveViewer(from: number[], to: number[], snapLimitM?: number): { position: Vec3; blocked: boolean; snapped: boolean; xy: Vec2 };
  headingFromYaw(yaw: number): number;
  yawFromHeading(heading: number): number;
  flyTo(place: Poi | Room | string): FlyToResult | null;
  walk(routeResult: RouteFound, options?: WalkOptions): ViewerWalk;
  walkableRgba(rgba?: [number, number, number, number]): Uint8ClampedArray;
}

export function createNavKit(bundle: NavBundle, options?: NavKitOptions): NavKit;
export function loadBundle(url: string, options?: NavKitOptions): Promise<NavKit>;
