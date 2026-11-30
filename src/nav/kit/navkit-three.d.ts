// Types of navkit-three.js. `THREE` is the viewer's three.js namespace (`import * as THREE`).
import type { NavKit, NavRoute, Poi, Vec3 } from "./navkit.js";

type ThreeNamespace = typeof import("three");
type Object3D = import("three").Object3D;
type Sprite = import("three").Sprite;
type PerspectiveCamera = import("three").PerspectiveCamera;
type Texture = import("three").Texture;

export interface RouteLineOptions {
  /** Ribbon width in metres (0.3). */
  widthM?: number;
  color?: number;
  /** Colour of the part already walked (see setProgress). */
  walkedColor?: number;
  /** Height above the floor, viewer units (0.01). */
  lift?: number;
  opacity?: number;
}

export interface RouteLine {
  object: Object3D;
  /** Replace the route; null or an unreachable result hides it. */
  update(route: NavRoute | null): void;
  /** Grey the first `distanceM` metres of the route. */
  setProgress(distanceM: number): void;
  dispose(): void;
}
export function createRouteLine(THREE: ThreeNamespace, kit: NavKit, route: NavRoute | null, options?: RouteLineOptions): RouteLine;

export interface PoiMarkerOptions {
  /** "top": above the object (default); "centre": at the object's box centre. */
  anchor?: "top" | "centre";
  /** POIs to mark (default: all with a standing point). */
  pois?: Poi[];
  /** Height of the label above the object's top, viewer units (0.55). */
  height?: number;
  /** Sprite height as a fraction of the screen (0.035). */
  size?: number;
  /** Labels further than this (viewer units) are hidden (14). */
  maxDistance?: number;
  camera?: PerspectiveCamera;
  /** The canvas: pointer events are listened to here. */
  domElement?: HTMLElement;
  onHover?(poi: Poi | null): void;
  onClick?(poi: Poi): void;
  /** Replaces the canvas label (for environments without `document`). */
  makeLabelTexture?(text: string, selected: boolean, poi: Poi): { texture: Texture; aspect: number };
}

export interface PoiMarkers {
  object: Object3D;
  /** Once per frame. */
  update(camera?: PerspectiveCamera): void;
  setSelected(id: string | null): void;
  /** Show only these POI ids; null shows all. */
  setVisibleIds(ids: string[] | null): void;
  sprites: Sprite[];
  dispose(): void;
}
export function createPoiMarkers(THREE: ThreeNamespace, kit: NavKit, options?: PoiMarkerOptions): PoiMarkers;

export interface RoomOutlineOptions {
  lift?: number;
  color?: number;
  /** Fill opacity, 0 for outlines only (0.12). */
  tintOpacity?: number;
}

export interface RoomOutlines {
  object: Object3D;
  update(): void;
  setActive(roomId: string | null): void;
  setVisible(visible: boolean): void;
  dispose(): void;
}
export function createRoomOutlines(THREE: ThreeNamespace, kit: NavKit, options?: RoomOutlineOptions): RoomOutlines;

export interface BeaconOptions {
  color?: number;
  /** Ring radius, viewer units (0.35). */
  radius?: number;
  /** Column height, viewer units (1.6). */
  height?: number;
}

export interface Beacon {
  object: Object3D;
  /** Viewer-space floor point; null hides the beacon. */
  setPosition(p: Vec3 | null): void;
  /** Animate; `timeS` in seconds. */
  update(timeS?: number): void;
  dispose(): void;
}
export function createBeacon(THREE: ThreeNamespace, options?: BeaconOptions): Beacon;
