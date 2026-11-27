// The scene's POI file (`<scene>/pois.json`) on the server: read it, and add or remove POIs in it
// through the local API (server/pois-api.ts, run by the Vite dev and preview servers).
//
// On a static host there is no API: `addToFile` then returns `{saved: false}` with the reason,
// and the caller keeps the POI in this browser's storage instead (src/poi/io.ts).

import type { Poi, SearchDoc } from "../nav/kit/navkit.js";

export interface SaveResult {
  saved: boolean;
  /** The stored record (with its `thumbnail` path when a picture was sent). */
  poi?: Poi;
  /** Why it was not saved to the file. */
  reason?: string;
}

/** Text of the scene's pois.json, or null when the scene has none. */
export async function readPoiFile(assetBase: string): Promise<string | null> {
  try {
    const response = await fetch(`${assetBase}pois.json`, { cache: "no-store" });
    if (!response.ok) return null;
    const text = await response.text();
    return text.trimStart().startsWith("{") ? text : null;
  } catch {
    return null;
  }
}

/** Append a POI (and its picture, a JPEG data URL) to the scene's pois.json. */
export async function addToFile(scene: string, poi: Poi, searchDoc: SearchDoc, thumbnail: string | null): Promise<SaveResult> {
  let response: Response;
  try {
    response = await fetch(`/api/pois/${encodeURIComponent(scene)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ poi, search_doc: searchDoc, thumbnail }),
    });
  } catch (error) {
    return { saved: false, reason: error instanceof Error ? error.message : String(error) };
  }
  const data = (await response.json().catch(() => ({}))) as { poi?: Poi; error?: string };
  if (response.status === 201 && data.poi) return { saved: true, poi: data.poi };
  if (response.status === 404 || response.status === 405) return { saved: false, reason: "this site cannot write files" };
  return { saved: false, reason: data.error ?? `${response.status} ${response.statusText}` };
}

/** Remove a POI that was added to the scene's pois.json. Returns true when it was there. */
export async function removeFromFile(scene: string, id: string): Promise<boolean> {
  try {
    const response = await fetch(`/api/pois/${encodeURIComponent(scene)}/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (!response.ok) return false;
    return ((await response.json()) as { removed?: boolean }).removed === true;
  } catch {
    return false;
  }
}
