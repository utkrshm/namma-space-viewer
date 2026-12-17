// Types and loaders for the files written by tools/build_scene.py (see docs/ASSETS.md).
//
// Coordinates: "viewer" space is three.js (y up, camera looks down -z), lengths in camera
// heights (median phone height above the floor, about 1.5 m). The floor is at y = 0.

import type { NavBundle } from "./nav/kit/navkit.js";

export const ASSET_BASE = "/assets";

export interface SceneSummary {
  id: string;
  title: string;
  poster: string;
  splat_bytes: number;
  splat_count: number;
  video_duration_s: number;
  pose_count: number;
}

export interface SceneMeta {
  schema_version: 1;
  id: string;
  title: string;
  /** Row-major 4×4, SfM world → viewer. Applied to the splat at runtime. */
  viewer_from_world: number[];
  splat: { url: string; bytes: number; count: number; source_ply_bytes: number };
  video: { url: string; bytes: number; width: number; height: number; fps: number; duration_s: number };
  poster: string;
  poses: { url: string; count: number };
  /** Chunk LOD bundle (lod-meta.json and block files), streamed by the app; see tools/build_lod.sh. */
  lod?: { url: string; blocks: number; levels: number; bytes: number };
  /** Navigation bundle (POIs, rooms, walkable grid); added by tools/add_nav_bundle.sh. */
  nav?: { url: string };
  /** Optional mesh of the room (GLB, floor frame: metres, z up), placed with the bundle's viewer_from_floor. */
  mesh?: { url: string; frame?: string };
  /** Video time (s) the viewer opens on. */
  start_t: number;
  /**
   * Start view chosen by the pipeline for tiered scenes (on the lowest floor, at least 1 m from its
   * edge, where most capture cameras stood): viewer-space eye `position` and level `look` direction. Without it the viewer starts
   * at the capture camera at start_t.
   */
  start?: { position: [number, number, number]; look: [number, number, number]; eye_height_m?: number; rule?: string };
  /** Top-down plan. Image right = +x, image down = +z, spanning the given ranges. */
  minimap: { url: string; width: number; height: number; x: [number, number]; z: [number, number] };
  bounds: { min: [number, number, number]; max: [number, number, number] };
  /**
   * Where free fly may go (white cells of the image): inside the building's outer walls.
   * Same orientation as the minimap; `y` is the allowed camera height range.
   */
  walkable: {
    url: string;
    width: number;
    height: number;
    x: [number, number];
    z: [number, number];
    y: [number, number];
    share: number;
  };
}

export interface CapturePose {
  /** Time in the capture video, seconds. */
  t: number;
  name: string;
  /** Camera position, viewer space. */
  p: [number, number, number];
  /** Camera orientation quaternion (x, y, z, w), three.js camera convention. */
  q: [number, number, number, number];
  /** Vertical field of view of the undistorted capture frame, degrees. */
  fov: number;
  /** Width / height of the capture frame. */
  aspect: number;
  split: "train" | "val";
}

export function sceneUrl(id: string, file: string): string {
  return `${ASSET_BASE}/${id}/${file}`;
}

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`${url}: ${response.status} ${response.statusText}`);
  }
  return (await response.json()) as T;
}

export async function loadIndex(): Promise<SceneSummary[]> {
  const index = await fetchJson<{ scenes: SceneSummary[] }>(`${ASSET_BASE}/index.json`);
  return index.scenes;
}

/** The scene's POI and room data, or null when the scene was built without it. */
export async function loadNavBundle(meta: SceneMeta): Promise<NavBundle | null> {
  return meta.nav ? fetchJson<NavBundle>(sceneUrl(meta.id, meta.nav.url)) : null;
}

export async function loadScene(id: string): Promise<{ meta: SceneMeta; poses: CapturePose[] }> {
  const meta = await fetchJson<SceneMeta>(sceneUrl(id, "meta.json"));
  const { frames } = await fetchJson<{ frames: CapturePose[] }>(sceneUrl(id, meta.poses.url));
  return { meta, poses: frames };
}
