// Export and import of POI edits as JSON, and the copy kept in localStorage.
//
// The exported file follows the backend's `pois.json` (spacegen `pois_export`): `version`,
// `pois`, `rooms`, `search`, `manual`. `pois` is the merged list in the same record shape.
// `manual` is the backend's own manual layer (`pois_manual.json`: rename / delete / add), so
// the team can feed it to `scripts/pois.py --manual` to bake the edits into the next run.
// The backend's manual layer has no "move", so a moved backend POI is written there as a
// delete plus an add with the same name. Keys that only the web viewer sets (`scene`,
// `exported_by`) carry no meaning for the backend and can be ignored.

import { roomAt } from "../nav/kit/navkit.js";
import { renameRoom } from "../rooms/model.ts";
import { addPoi, applyEdits, deletePoi, emptyEdits, renamePoi } from "./model.ts";
import type { NavBundle, NavKit, Poi, PoiEdits, PoiPatch } from "./model.ts";

export const EXPORT_VERSION = 1;

/** One edit of the backend's manual layer (spacegen `load_manual`). */
export interface ManualLayer {
  version: 1;
  rename: { id: string; label: string }[];
  delete: string[];
  add: { label: string; xy: [number, number]; category: string; aliases: string[]; size_m: number[] }[];
  /** Room names, as the backend's `rooms` edits: the room is found by a point inside it. */
  rooms: { at: [number, number]; label: string; aliases: string[] }[];
}

export interface PoiExport {
  version: 1;
  exported_by: "gausswalk";
  scene: string;
  frame: { description: string };
  pois: Poi[];
  rooms: NavBundle["rooms"];
  search: NavBundle["search"];
  manual: ManualLayer;
}

const FRAME_TEXT = "floor frame: x, y metres on the floor (y up), z up, floor z = 0";

/** The backend's manual layer that gives the same result as `edits`. */
export function manualLayer(bundle: NavBundle, edits: PoiEdits): ManualLayer {
  const layer: ManualLayer = { version: 1, rename: [], delete: [...edits.deleted], add: [], rooms: [] };
  for (const room of bundle.rooms) {
    const name = edits.rooms?.[room.id];
    if (name) layer.rooms.push({ at: [room.centre_m[0], room.centre_m[1]], label: name, aliases: [room.label] });
  }
  const base = new Map(bundle.pois.map((p) => [p.id, p]));
  const asAdd = (p: Poi) => ({
    label: p.label,
    xy: [p.centre_m[0], p.centre_m[1]] as [number, number],
    category: p.category ?? "place",
    aliases: p.aliases,
    size_m: p.box?.size_m ?? [0.8, 0.8, 1.0],
  });

  for (const [id, patch] of Object.entries(edits.changed)) {
    const original = base.get(id);
    if (!original) continue;
    if (patch.centre_m) {
      // Moved: the backend can only delete and add.
      layer.delete.push(id);
      layer.add.push(asAdd({ ...original, ...patch, label: patch.label ?? original.label }));
    } else if (patch.label) {
      layer.rename.push({ id, label: patch.label });
    }
  }
  layer.add.push(...edits.added.map(asAdd));
  return layer;
}

export function exportEdits(bundle: NavBundle, edits: PoiEdits): PoiExport {
  const merged = applyEdits(bundle, edits);
  return {
    version: EXPORT_VERSION,
    exported_by: "gausswalk",
    scene: edits.scene,
    frame: { description: FRAME_TEXT },
    pois: merged.pois,
    rooms: merged.rooms,
    search: merged.search,
    manual: manualLayer(bundle, edits),
  };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Edits that turn the backend POIs of `kit` into the POIs listed in `pois` (an exported file's
 * `pois`). `kit` is the base scene, without edits.
 */
function diffFromList(kit: NavKit, scene: string, pois: Poi[], rooms: NavBundle["rooms"] = []): PoiEdits {
  const baseById = new Map(kit.pois.map((p) => [p.id, p]));
  const listed = new Set(pois.map((p) => p.id));
  const edits = emptyEdits(scene);
  for (const room of rooms) {
    const original = kit.rooms.find((r) => r.id === room.id);
    if (original && room.label !== original.label) edits.rooms[room.id] = room.label;
  }
  edits.deleted = kit.pois.filter((p) => !listed.has(p.id)).map((p) => p.id);

  for (const poi of pois) {
    const original = baseById.get(poi.id);
    if (!original) {
      edits.added.push(poi);
      continue;
    }
    const patch: PoiPatch = {};
    // A rename adds the old name to `aliases` (see `patched`); compare labels only.
    if (poi.label !== original.label) patch.label = poi.label;
    if (!same(poi.centre_m, original.centre_m)) {
      patch.centre_m = poi.centre_m;
      patch.room = poi.room;
      patch.box = poi.box;
      patch.standing_point = poi.standing_point;
    }
    if (Object.keys(patch).length) edits.changed[poi.id] = patch;
  }
  return edits;
}

/** Edits from a bare manual layer (`pois_manual.json`) applied to the base scene. */
function fromManualLayer(kit: NavKit, scene: string, layer: Partial<ManualLayer>): PoiEdits {
  let edits = emptyEdits(scene);
  for (const id of layer.delete ?? []) edits = deletePoi(edits, id);
  for (const r of layer.rename ?? []) edits = renamePoi(edits, r.id, r.label);
  for (const a of layer.add ?? []) edits = addPoi(edits, kit, a.label, a.xy).edits;
  for (const r of layer.rooms ?? []) {
    const room = roomAt(kit.rooms, r.at);
    if (room) edits.rooms = renameRoom(edits.rooms, room.id, r.label);
  }
  return edits;
}

/** Read an exported file (or a bare manual layer) into edits against the base scene `kit`. */
export function importEdits(kit: NavKit, scene: string, text: string): PoiEdits {
  const data = JSON.parse(text) as Omit<Partial<PoiExport> & Partial<ManualLayer>, "rooms"> & { rooms?: unknown[] };
  if (Array.isArray(data.pois)) {
    if (data.scene && data.scene !== scene) throw new Error(`This file is for scene "${data.scene}", not "${scene}"`);
    return diffFromList(kit, scene, data.pois, (data.rooms ?? []) as NavBundle["rooms"]);
  }
  if (data.rename || data.delete || data.add || data.rooms) return fromManualLayer(kit, scene, data as Partial<ManualLayer>);
  throw new Error("Not a POI file: it has no `pois` list and no rename / delete / add");
}

// ── localStorage ───────────────────────────────────────────────────────

const KEY = "gausswalk.poi-edits.v1.";

/** The part of the Storage interface used here, so tests can pass a plain object. */
export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function saveEdits(store: KeyValueStore, edits: PoiEdits): void {
  const empty = !edits.added.length && !edits.deleted.length && !Object.keys(edits.changed).length && !Object.keys(edits.rooms ?? {}).length;
  if (empty) store.removeItem(KEY + edits.scene);
  else store.setItem(KEY + edits.scene, JSON.stringify(edits));
}

export function loadEdits(store: KeyValueStore, scene: string): PoiEdits {
  try {
    const value = JSON.parse(store.getItem(KEY + scene) ?? "null") as PoiEdits | null;
    if (value && value.version === 1 && value.scene === scene) return { ...emptyEdits(scene), ...value };
  } catch {
    // Broken or blocked storage: start without edits.
  }
  return emptyEdits(scene);
}

