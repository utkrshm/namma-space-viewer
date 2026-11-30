// Manual names: renaming POIs and rooms and adding POIs by hand, for names no detector can
// know ("Meeting Room A"). Edits live in localStorage per scene and use the pipeline's
// `pois_manual.json` schema (spacegen/pois.py, "Manual layer"), so an exported file can be
// passed to `scripts/pois.py --manual` and baked into the next build.
//
// Coordinates are floor metres (x, y), as in nav_bundle.json.

import { createNavKit, normalise, type NavBundle, type NavKit, type NavKitOptions, type Poi, type Room, type SearchDoc, type Vec2 } from "./kit/navkit.js";

export interface PoiRename {
  id: string;
  label: string;
  aliases?: string[];
}

export interface PoiAddition {
  label: string;
  xy: Vec2;
  category?: string;
  aliases?: string[];
  size_m?: [number, number, number];
}

export interface RoomRename {
  id: string;
  label: string;
  aliases?: string[];
}

/** The `pois_manual.json` schema, version 1. */
export interface ManualEdits {
  version: 1;
  rename: PoiRename[];
  delete: string[];
  add: PoiAddition[];
  rooms: RoomRename[];
}

const STORAGE_PREFIX = "gausswalk.manual.";
const DEFAULT_SIZE: [number, number, number] = [0.8, 0.8, 1.0];
const STAND_LIMIT_M = 3;

export function emptyEdits(): ManualEdits {
  return { version: 1, rename: [], delete: [], add: [], rooms: [] };
}

export function isEmpty(edits: ManualEdits): boolean {
  return !edits.rename.length && !edits.delete.length && !edits.add.length && !edits.rooms.length;
}

export function loadEdits(sceneId: string): ManualEdits {
  try {
    const text = localStorage.getItem(STORAGE_PREFIX + sceneId);
    return text ? parseEdits(text) : emptyEdits();
  } catch {
    return emptyEdits(); // storage blocked or the saved text is damaged
  }
}

export function saveEdits(sceneId: string, edits: ManualEdits): void {
  try {
    if (isEmpty(edits)) localStorage.removeItem(STORAGE_PREFIX + sceneId);
    else localStorage.setItem(STORAGE_PREFIX + sceneId, JSON.stringify(edits));
  } catch {
    console.warn("manual edits could not be saved in this browser");
  }
}

/** Parse and check a `pois_manual.json` text; throws with a readable message when invalid. */
export function parseEdits(text: string): ManualEdits {
  const value = JSON.parse(text) as Partial<ManualEdits>;
  const known = new Set(["version", "rename", "delete", "add", "rooms"]);
  const unknown = Object.keys(value).filter((key) => !known.has(key));
  if (unknown.length) throw new Error(`unknown keys: ${unknown.join(", ")}`);

  const edits: ManualEdits = { ...emptyEdits(), ...value, version: 1 };
  const isXy = (xy: unknown) => Array.isArray(xy) && xy.length === 2 && xy.every(Number.isFinite);
  if (!edits.rename.every((e) => typeof e.id === "string" && typeof e.label === "string")) {
    throw new Error('each "rename" needs an id and a label');
  }
  if (!edits.rooms.every((e) => typeof e.id === "string" && typeof e.label === "string")) {
    throw new Error('each "rooms" entry needs an id and a label');
  }
  if (!edits.add.every((e) => typeof e.label === "string" && isXy(e.xy))) {
    throw new Error('each "add" needs a label and an xy position (floor metres)');
  }
  return edits;
}

export function serialiseEdits(edits: ManualEdits): string {
  return JSON.stringify(edits, null, 1);
}

/** Id of an added POI: its label and its position, so the same edit always gets the same id. */
export function addedId(edit: PoiAddition): string {
  const slug = edit.label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const cell = (v: number) => `${v < 0 ? "-" : "+"}${Math.abs(Math.round(v * 4))}`;
  return `manual-${slug}-x${cell(edit.xy[0])}y${cell(edit.xy[1])}`;
}

/** Search documents for POIs and rooms: the same fields as `pois_search.build_index`. */
function buildIndex(pois: Poi[], rooms: Room[]): SearchDoc[] {
  const roomById = new Map(rooms.map((room) => [room.id, room]));
  const round3 = (v: number) => Math.round(v * 1000) / 1000;
  const aliasTokens = (aliases: string[]) => [...new Set(aliases.flatMap((a) => normalise(a)))].sort();

  const docs: SearchDoc[] = pois.map((poi) => ({
    id: poi.id,
    type: "poi",
    label: poi.label,
    tokens: {
      label: normalise(poi.label),
      alias: aliasTokens(poi.aliases ?? []),
      category: normalise(poi.category ?? ""),
      hint: aliasTokens(poi.hints ?? []),
      room: poi.room && roomById.has(poi.room) ? normalise(roomById.get(poi.room)!.label) : [],
    },
    xy: [round3(poi.centre_m[0]), round3(poi.centre_m[1])],
    room: poi.room,
    confidence: poi.confidence ?? 0.5,
  }));
  for (const room of rooms) {
    docs.push({
      id: room.id,
      type: "room",
      label: room.label,
      tokens: { label: normalise(room.label), alias: aliasTokens(room.aliases ?? []), category: ["room"], hint: [], room: [] },
      xy: [round3(room.centre_m[0]), round3(room.centre_m[1])],
      room: room.id,
      confidence: room.confidence ?? 0.5,
      polygon: room.polygon_m,
    });
  }
  return docs;
}

/**
 * A new kit with the edits applied to `base` (the kit is not changed). Edits whose id matches
 * nothing are skipped and returned in `unmatched`. An added POI gets the nearest walkable
 * floor cell (within 3 m) as its standing point, so it can be routed to like any other.
 * `options` are the ones `base` was created with (the scene's exact `viewer_from_world`).
 */
export function applyEdits(
  base: NavKit,
  edits: ManualEdits,
  options: NavKitOptions,
): { kit: NavKit; unmatched: string[] } {
  if (isEmpty(edits)) return { kit: base, unmatched: [] };

  const unmatched: string[] = [];
  const removed = new Set(edits.delete);
  const pois: Poi[] = base.pois.filter((poi) => !removed.has(poi.id)).map((poi) => ({ ...poi }));
  const rooms: Room[] = base.rooms.map((room) => ({ ...room }));

  for (const id of edits.delete) if (!base.byId.has(id)) unmatched.push(`delete ${id}`);
  for (const edit of edits.rename) {
    const poi = pois.find((p) => p.id === edit.id);
    if (!poi) {
      unmatched.push(`rename ${edit.id}`);
      continue;
    }
    const keep = [poi.label, ...(poi.aliases ?? [])];
    poi.label = edit.label;
    poi.aliases = [...new Set([...keep, ...(edit.aliases ?? [])])].filter((a) => a !== edit.label).sort();
    poi.kind = "manual";
  }
  for (const edit of edits.rooms) {
    const room = rooms.find((r) => r.id === edit.id);
    if (!room) {
      unmatched.push(`room ${edit.id}`);
      continue;
    }
    room.label = edit.label;
    room.aliases = [...new Set(edit.aliases ?? [])].sort();
    room.confidence = 1;
  }
  for (const edit of edits.add) {
    const room = base.roomAt(edit.xy);
    const size = edit.size_m ?? DEFAULT_SIZE;
    const stand = base.nearestWalkable(edit.xy, STAND_LIMIT_M);
    const centre: [number, number, number] = [edit.xy[0], edit.xy[1], size[2] / 2];
    pois.push({
      id: addedId(edit),
      label: edit.label,
      category: edit.category ?? "place",
      aliases: edit.aliases ?? [],
      hints: [],
      kind: "manual",
      confidence: 1,
      room: room ? room.id : null,
      centre_m: centre,
      box: { centre_m: centre, size_m: size, yaw_rad: 0 },
      standing_point: stand ? { xy_m: stand.xy, distance_m: stand.distance_m } : null,
      view: null,
      thumbnail: null,
      route_from_start: null,
    });
  }
  for (const room of rooms) room.pois = pois.filter((poi) => poi.room === room.id).map((poi) => poi.id);

  const bundle: NavBundle = { ...base.bundle, pois, rooms, search: { docs: buildIndex(pois, rooms) } };
  return { kit: createNavKit(bundle, options), unmatched };
}
