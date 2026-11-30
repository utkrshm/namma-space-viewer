// The scene's POIs come from its pois.json (required, docs/ASSETS.md); nav_bundle.json gives the
// walkable grid, the frames, the room outlines and the doorways. Pure logic, no DOM.
//
// pois.json is the pipeline's own POI file (spacegen `scripts/pois.py`), copied per scene, plus
// any places added in the viewer. Its `pois` replace the bundle's `pois`. Its `rooms` and
// `search` are not used: the pipeline numbers its rooms differently (room-x+4y+1) from the
// bundle's room outlines (Room A, ...), so each POI's `room` is set again in terms of the
// bundle's rooms, and the search documents are built again from the POIs and those rooms
// (`applyEdits`). The room of a POI is, in order: its own
// `room` when that is one of the bundle's rooms (places added in the viewer); the room the
// bundle's export gave the POI with the same id (the export also places POIs that sit just
// outside every outline); the outline that holds its centre. Apart from that room lookup, the
// bundle's own `pois` and `search` keys are not used.
//
// Frame: both files use the floor frame (x, y metres on the floor, z up) of the same run.

import { roomAt } from "../nav/kit/navkit.js";
import { applyEdits, emptyEdits, type NavBundle, type Poi } from "./model.ts";

export interface PoiFile {
  version: number;
  pois: Poi[];
  rooms?: unknown[];
  search?: unknown;
  manual?: unknown;
  /** The rooms' names, by bundle room id ("Room A" -> "Dining Room"); edited live in R2. */
  room_names?: Record<string, string>;
}

/** Parse and check a pois.json text. Throws when it is not a POI file. */
export function parsePoiFile(text: string): PoiFile {
  const data = JSON.parse(text) as PoiFile;
  if (!data || !Array.isArray(data.pois)) throw new Error("pois.json has no `pois` list");
  for (const poi of data.pois) {
    if (typeof poi.id !== "string" || typeof poi.label !== "string" || !Array.isArray(poi.centre_m)) {
      throw new Error(`pois.json: POI ${JSON.stringify(poi.id)} lacks id, label or centre_m`);
    }
  }
  return data;
}

/** The bundle the viewer uses: the bundle's grid, rooms and doorways with the file's POIs. */
export function sceneBundle(navBundle: NavBundle, file: PoiFile): NavBundle {
  const roomIds = new Set(navBundle.rooms.map((r) => r.id));
  const exported = new Map(navBundle.pois.map((p) => [p.id, p.room]));
  const pois = file.pois.map((poi) => {
    let room: string | null = poi.room && roomIds.has(poi.room) ? poi.room : (exported.get(poi.id) ?? null);
    if (room === null || !roomIds.has(room)) room = roomAt(navBundle.rooms, [poi.centre_m[0], poi.centre_m[1]])?.id ?? null;
    return { ...poi, aliases: poi.aliases ?? [], hints: poi.hints ?? [], room };
  });
  // The scene's room names (pois.json, edited live in R2) rename the bundle's rooms for everyone.
  return applyEdits({ ...navBundle, pois }, { ...emptyEdits(""), rooms: file.room_names ?? {} });
}
