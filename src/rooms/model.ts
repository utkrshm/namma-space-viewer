// Rooms in the viewer: list order, user names, doorway markers and room pictures.
// Pure data logic (no DOM, no three.js), so Node tests can run it on the real bundle.
//
// Frames and units: floor frame, metres (x, y on the floor, z up, floor z = 0), as in the
// scene's `nav_bundle.json`. Viewer space is the splat's space (y up); `NavKit.floorToViewer`
// converts.
//
// Backend contract (spacegen `viewer_export`):
//   rooms[].id / label    generic "Room A", "Room B", ... (by area, largest first)
//   rooms[].room_images   [{frame, t_s, centre_m, thumbnail}] up to 12, in capture order
//   doorways[]            {id, rooms: [idA, idB], centre_m: [x, y, 0], width_m, source}
// The user's names are kept apart (`PoiEdits.rooms`, id -> name) and laid over `label` here.

import type { NavBundle, NavKit, Room, SearchDoc, Vec2, Vec3 } from "../nav/kit/navkit.js";

export interface RoomImage {
  frame: string;
  /** Capture time in the source video, seconds. */
  t_s: number;
  centre_m: Vec2;
  /** Small jpg, path relative to the bundle's folder; null when none was written. */
  thumbnail: string | null;
}

export interface Doorway {
  id: string;
  /** The two room ids this doorway connects. */
  rooms: [string, string];
  /** Floor frame, metres, z up. */
  centre_m: Vec3;
  width_m: number;
  source?: string;
}

export type BundleRoom = Room & { room_images?: RoomImage[] };
export type BundleWithRooms = NavBundle & { doorways?: Doorway[]; mesh?: MeshRecord };

/** The collision mesh a bundle points at (`transforms.viewer_from_floor` maps it to viewer space). */
export interface MeshRecord {
  /** GLB path relative to the bundle's folder. Its frame is the floor frame (z up). */
  url: string;
  frame: string;
}

/** Height of the doorway markers above the floor, metres. */
export const DOORWAY_MARKER_HEIGHT_M = 1.2;

/** "Room A" < "Room B" < ... < "Room Z" < "Room AA": by letter count, then alphabetically. */
export function compareRoomIds(a: string, b: string): number {
  const key = (id: string) => id.replace(/^Room /, "");
  const [x, y] = [key(a), key(b)];
  return x.length - y.length || (x < y ? -1 : x > y ? 1 : 0);
}

/** Rooms as the dropdown lists them: generic id order, which is the backend's area order. */
export function orderedRooms<T extends { id: string }>(rooms: T[]): T[] {
  return [...rooms].sort((a, b) => compareRoomIds(a.id, b.id));
}

// ── Names ──────────────────────────────────────────────────────────────

/** Room names the user gave, by room id. */
export type RoomNames = Record<string, string>;

/** Set (or, with an empty name, clear) the name of a room. Returns new names. */
export function renameRoom(names: RoomNames, id: string, name: string): RoomNames {
  const next = { ...names };
  const trimmed = name.trim();
  if (trimmed) next[id] = trimmed;
  else delete next[id];
  return next;
}

/** Name shown for a room: the user's name, else the backend's label. */
export function displayName(room: Pick<Room, "id" | "label">, names: RoomNames): string {
  return names[room.id] ?? room.label;
}

/** Rooms with the user's names as `label`; the previous label stays findable as an alias. */
export function applyRoomNames<T extends Room>(rooms: T[], names: RoomNames): T[] {
  return rooms.map((room) => {
    const name = names[room.id];
    if (!name || name === room.label) return room;
    return { ...room, label: name, aliases: [...new Set([room.label, ...room.aliases])], named_by: "user" } as T;
  });
}

/** Search document of a room (same shape as the backend's `build_index`). */
export function roomDocument(room: Room, normalise: (text: string) => string[]): SearchDoc {
  return {
    id: room.id,
    type: "room",
    label: room.label,
    tokens: {
      label: normalise(room.label),
      alias: room.aliases.flatMap(normalise),
      category: ["room"],
      hint: [],
      room: [],
    },
    xy: [room.centre_m[0], room.centre_m[1]],
    room: room.id,
    confidence: room.confidence,
    polygon: room.polygon_m,
  } as SearchDoc;
}

// ── Doorways ───────────────────────────────────────────────────────────

/** Where a doorway marker goes in viewer space: the doorway centre at marker height. */
export function doorwayMarkerPosition(kit: NavKit, door: Doorway): Vec3 {
  return kit.floorToViewer([door.centre_m[0], door.centre_m[1], DOORWAY_MARKER_HEIGHT_M]);
}

/** "Bedroom 1 <-> Dining room", with the user's names. */
export function doorwayLabel(door: Doorway, rooms: Room[]): string {
  const name = (id: string) => rooms.find((r) => r.id === id)?.label ?? id;
  return `${name(door.rooms[0])} ↔ ${name(door.rooms[1])}`;
}

export function doorwaysOf(bundle: NavBundle): Doorway[] {
  return (bundle as BundleWithRooms).doorways ?? [];
}

// ── Room pictures ──────────────────────────────────────────────────────

/** "4:18" for 258.9 s. */
export function formatTime(seconds: number): string {
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** The room's pictures with full URLs, skipping entries that have no thumbnail. */
export function roomPictures(room: BundleRoom, baseUrl: string): { url: string; time: string; frame: string }[] {
  return (room.room_images ?? [])
    .filter((image) => image.thumbnail)
    .map((image) => ({ url: baseUrl + image.thumbnail, time: formatTime(image.t_s), frame: image.frame }));
}

// ── Frames ─────────────────────────────────────────────────────────────

/**
 * Row-major 4x4 from the floor frame (z up, metres) to viewer space, read off the nav kit, so it
 * follows whichever `viewer_from_world` the kit was made with (the scene's own `meta.json` wins
 * over the bundle's copy). The bundle's `transforms.viewer_from_floor` is the same matrix for the
 * bundle's own `viewer_from_world`.
 */
export function viewerFromFloorOf(kit: NavKit): number[] {
  const o = kit.floorToViewer([0, 0, 0]);
  const x = kit.floorToViewer([1, 0, 0]);
  const y = kit.floorToViewer([0, 1, 0]);
  const z = kit.floorToViewer([0, 0, 1]);
  return [
    x[0] - o[0], y[0] - o[0], z[0] - o[0], o[0],
    x[1] - o[1], y[1] - o[1], z[1] - o[1], o[1],
    x[2] - o[2], y[2] - o[2], z[2] - o[2], o[2],
    0, 0, 0, 1,
  ]; // fmt: skip
}
