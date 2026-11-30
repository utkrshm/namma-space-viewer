// POI data model and the pure edit operations on it (no DOM, no three.js).
//
// Frames and units: every position is in the backend's floor frame, metres. x, y lie on the
// floor, z is up, and the floor is z = 0. It is the frame of `pois.json` and of the scene's
// `nav_bundle.json`; `NavKit.floorToViewer` / `viewerToFloor` convert to and from the viewer.
//
// Data flow:
//   backend bundle (read-only)  +  PoiEdits (the user's changes)  --applyEdits-->  merged bundle
// The backend POIs are never modified. A change to one is stored as a patch under its id,
// so the backend can be re-run and the patches still apply. POIs the user adds live in
// `added`, in the same record shape the backend uses for its own manual POIs (`kind: "manual"`).

import { createNavKit, normalise, roomAt } from "../nav/kit/navkit.js";
import type { NavBundle, NavKit, Poi, Room, SearchDoc, Vec2, Vec3 } from "../nav/kit/navkit.js";
import { applyRoomNames, roomDocument, type RoomNames } from "../rooms/model.ts";

export type { NavBundle, NavKit, Poi, Room };

/** Edge of the grid the backend rounds POI ids to (`ID_CELL` in spacegen/pois.py), metres. */
const ID_CELL = 0.5;
/** Size of the box given to a POI placed by hand: along, across, height (metres). */
const MANUAL_SIZE: Vec3 = [0.8, 0.8, 1.0];
/** Largest distance from a placed POI to its standing point (metres). */
const SNAP_LIMIT_M = 1.5;

/** Fields of a backend POI that the user can change. Everything else stays as built. */
export interface PoiPatch {
  label?: string;
  /** New position, floor metres. `room`, `box`, `standing_point` and `view` follow it. */
  centre_m?: Vec3;
  room?: string | null;
  box?: Poi["box"];
  standing_point?: Poi["standing_point"];
}

export interface PoiEdits {
  version: 1;
  /** Scene id the edits belong to. */
  scene: string;
  /** POIs created by hand (full records, `kind: "manual"`). Rename and move change them in place. */
  added: Poi[];
  /** Patches for backend POIs, by id. */
  changed: Record<string, PoiPatch>;
  /** Ids of backend POIs the user removed. */
  deleted: string[];
  /** Names the user gave rooms, by room id (the backend's ids stay "Room A", ...). */
  rooms: RoomNames;
}

export function emptyEdits(scene: string): PoiEdits {
  return { version: 1, scene, added: [], changed: {}, deleted: [], rooms: {} };
}

export function editCount(edits: PoiEdits): number {
  return edits.added.length + Object.keys(edits.changed).length + edits.deleted.length + Object.keys(edits.rooms ?? {}).length;
}

// ── Helpers ────────────────────────────────────────────────────────────

export function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/ /g, "-") || "poi";
}

/** Same rule as the backend's `make_id`: slug plus the centre on a 0.5 m grid. */
export function makeId(prefix: string, x: number, y: number): string {
  const cell = (v: number) => {
    const n = Math.round(v / ID_CELL);
    return `${n < 0 ? "-" : "+"}${Math.abs(n)}`;
  };
  return `${prefix}-x${cell(x)}y${cell(y)}`;
}

function round3(values: number[]): number[] {
  return values.map((v) => Math.round(v * 1000) / 1000);
}

/** Box, room and standing point of a POI centred at `centre`, from the base scene's grid and rooms. */
function placement(kit: NavKit, centre: Vec3, size: Vec3): Pick<Poi, "box" | "room" | "standing_point" | "centre_m"> {
  const [x, y] = centre;
  const [along, across, height] = size;
  const boxCentre = [x, y, height / 2] as Vec3;
  const stand = kit.nearestWalkable([x, y], SNAP_LIMIT_M);
  const room = roomAt(kit.rooms, [x, y]);
  return {
    centre_m: round3([x, y, height / 2]) as Vec3,
    box: {
      centre_m: round3(boxCentre) as Vec3,
      size_m: size,
      yaw_rad: 0,
      footprint_m: [
        [x - along / 2, y - across / 2],
        [x + along / 2, y - across / 2],
        [x + along / 2, y + across / 2],
        [x - along / 2, y + across / 2],
      ].map((p) => round3(p) as Vec2),
    },
    room: room ? room.id : null,
    standing_point: stand ? { xy_m: round3(stand.xy) as Vec2, distance_m: Math.round(stand.distance_m * 100) / 100 } : null,
  };
}

/** Floor point (metres) that a click at the viewer point `viewerPoint` means. */
export function floorPoint(kit: NavKit, viewerPoint: Vec3): Vec3 {
  return kit.viewerToFloor(viewerPoint);
}

// ── Edit operations (each returns new edits; the input is never changed) ──

function uniqueId(base: string, taken: Set<string>): string {
  let id = base;
  while (taken.has(id)) id += "b";
  return id;
}

/** Add a POI named `label` at floor point `point` (x, y, metres; z is ignored). `kit` is the base scene. */
export function addPoi(edits: PoiEdits, kit: NavKit, label: string, point: Vec3 | Vec2): { edits: PoiEdits; poi: Poi } {
  const name = label.trim();
  if (!name) throw new Error("A POI needs a name");
  const [x, y] = point;
  const taken = new Set([...kit.byId.keys(), ...edits.added.map((p) => p.id)]);
  const id = uniqueId(makeId(`manual-${slug(name)}`, x, y), taken);
  const poi: Poi = {
    id,
    label: name,
    category: "place",
    aliases: [],
    hints: [],
    kind: "manual",
    confidence: 1,
    ...placement(kit, [x, y, 0], MANUAL_SIZE),
    view: null,
    thumbnail: null,
    route_from_start: null,
  };
  return { edits: { ...edits, added: [...edits.added, poi] }, poi };
}

function mapAdded(edits: PoiEdits, id: string, change: (poi: Poi) => Poi): PoiEdits {
  return { ...edits, added: edits.added.map((p) => (p.id === id ? change(p) : p)) };
}

export function isAdded(edits: PoiEdits, id: string): boolean {
  return edits.added.some((p) => p.id === id);
}

export function renamePoi(edits: PoiEdits, id: string, label: string): PoiEdits {
  const name = label.trim();
  if (!name) throw new Error("A POI needs a name");
  if (isAdded(edits, id)) return mapAdded(edits, id, (p) => ({ ...p, label: name }));
  return { ...edits, changed: { ...edits.changed, [id]: { ...edits.changed[id], label: name } } };
}

/** Move a POI to floor point `point` (x, y metres). `kit` is the base scene; `base` the POI as the backend built it. */
export function movePoi(edits: PoiEdits, kit: NavKit, id: string, point: Vec3 | Vec2): PoiEdits {
  const [x, y] = point;
  const current = isAdded(edits, id) ? edits.added.find((p) => p.id === id)! : kit.pois.find((p) => p.id === id);
  if (!current) throw new Error(`No POI ${id}`);
  const size = current.box?.size_m ?? MANUAL_SIZE;
  const spot = placement(kit, [x, y, 0], size);
  if (isAdded(edits, id)) return mapAdded(edits, id, (p) => ({ ...p, ...spot, view: null }));
  const { centre_m, room, box, standing_point } = spot;
  return { ...edits, changed: { ...edits.changed, [id]: { ...edits.changed[id], centre_m, room, box, standing_point } } };
}

export function deletePoi(edits: PoiEdits, id: string): PoiEdits {
  if (isAdded(edits, id)) return { ...edits, added: edits.added.filter((p) => p.id !== id) };
  const changed = { ...edits.changed };
  delete changed[id];
  return { ...edits, changed, deleted: edits.deleted.includes(id) ? edits.deleted : [...edits.deleted, id] };
}

/** Undo every change to a backend POI (also brings back a deleted one). */
export function resetPoi(edits: PoiEdits, id: string): PoiEdits {
  const changed = { ...edits.changed };
  delete changed[id];
  return { ...edits, changed, deleted: edits.deleted.filter((d) => d !== id) };
}

// ── Merging ────────────────────────────────────────────────────────────

/** The backend POI with the user's patch on top. A moved POI loses its stored view and photo. */
function patched(poi: Poi, patch: PoiPatch): Poi {
  const moved = patch.centre_m !== undefined;
  return {
    ...poi,
    ...patch,
    label: patch.label ?? poi.label,
    // Keep the old name findable after a rename, like the backend's rename does.
    aliases: patch.label && patch.label !== poi.label ? [...new Set([poi.label, ...poi.aliases])] : poi.aliases,
    view: moved ? null : poi.view,
    thumbnail: moved ? null : poi.thumbnail,
    route_from_start: moved ? null : poi.route_from_start,
  };
}

export function searchDocument(poi: Poi, rooms: Room[]): SearchDoc {
  const room = rooms.find((r) => r.id === poi.room);
  return {
    id: poi.id,
    type: "poi",
    label: poi.label,
    tokens: {
      label: normalise(poi.label),
      alias: poi.aliases.flatMap(normalise),
      category: poi.category ? normalise(poi.category) : [],
      hint: poi.hints.flatMap(normalise),
      room: room ? normalise(room.label) : [],
    },
    xy: [poi.centre_m[0], poi.centre_m[1]],
    room: poi.room,
    confidence: poi.confidence,
  };
}

/** The bundle as the viewer should use it: backend POIs with the edits applied. */
export function applyEdits(bundle: NavBundle, edits: PoiEdits): NavBundle {
  const gone = new Set(edits.deleted);
  const pois = [
    ...bundle.pois.filter((p) => !gone.has(p.id)).map((p) => (edits.changed[p.id] ? patched(p, edits.changed[p.id]) : p)),
    ...edits.added,
  ];
  const named = applyRoomNames(bundle.rooms, edits.rooms ?? {});
  const rooms = named.map((r) => ({ ...r, pois: pois.filter((p) => p.room === r.id).map((p) => p.id) }));
  const roomDocs = rooms.map((r) => roomDocument(r, normalise));
  return { ...bundle, pois, rooms, search: { docs: [...roomDocs, ...pois.map((p) => searchDocument(p, rooms))] } };
}

/** Kit over the merged bundle; `options` as for `createNavKit`. */
export function mergedKit(bundle: NavBundle, edits: PoiEdits, options?: Parameters<typeof createNavKit>[1]): NavKit {
  return createNavKit(applyEdits(bundle, edits), options);
}

/** How the user changed a POI, for the list in the panel. */
export type PoiState = "backend" | "edited" | "added";

export function stateOf(edits: PoiEdits, id: string): PoiState {
  if (isAdded(edits, id)) return "added";
  return edits.changed[id] ? "edited" : "backend";
}
