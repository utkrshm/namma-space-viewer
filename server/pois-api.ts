// Local POI file API: writes POIs added in the viewer into the scene's `pois.json`.
//
// It runs inside the Vite dev and preview servers (vite.config.ts), so it works when the site is
// run from this repository. A static host (Cloudflare Pages) has no such endpoint; there the
// viewer keeps added POIs in the browser (localStorage) and says so.
//
//   POST   /api/pois/<scene>        body {poi, search_doc?, thumbnail?}  -> 201 {poi, file}
//   DELETE /api/pois/<scene>/<id>   removes a POI that was added here     -> 200 {removed}
//
// Files, under `root` (build/assets/ by default):
//   <scene>/pois.json              the scene's POI file. Created on the first write from the
//                                  scene's nav_bundle.json. Same keys as the viewer's export and
//                                  the backend's pois.json: version, pois, rooms, search, manual.
//                                  Each added POI is appended to `pois` (full record, floor frame,
//                                  metres), to `search.docs`, and to `manual.add` (the backend's
//                                  manual layer, so `scripts/pois.py --manual` can bake it in).
//   <scene>/pois_thumbs/<id>.jpg   the picture sent with the POI (a crop of the splat render at
//                                  the click), referenced by the POI's `thumbnail`.
//
// pois.json is required per scene (docs/ASSETS.md). It is normally a link to a copy under the
// source checkout's outputs/ (outputs/spacegen/r2/scene_pois/<scene>/pois.json). Writing through
// that link is allowed only when its resolved target lies inside `linkRoot` (that outputs/
// folder); the file is then written at the resolved path, and pictures go to `pois_thumbs/` next
// to it, linked into the scene folder. Every other link is refused.
//
// Only this machine may write: a request that came through a tunnel or proxy (an ngrok link) or
// names another host is answered 405, so the viewer keeps the POI in that browser instead, as
// on a static host.
//
// Safety: the scene folder must be a real directory (not a symlink) under `root`, links are
// checked as above, ids and names are checked, bodies are limited to 2 MB, and writes go through
// a temporary file and a rename so a crash cannot leave half a file.

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join, resolve, sep } from "node:path";

/** Links may point into this folder (the source checkout's outputs/). */
export const DEFAULT_LINK_ROOT = "/home/utkarsh/namma-space-iitb-vyas/outputs";

export interface ApiOptions {
  /** Resolved link targets must lie inside this folder; other links are refused. */
  linkRoot?: string;
}

const MAX_BODY = 2 * 1024 * 1024;
const MAX_THUMB = 1024 * 1024;
const SCENE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const POI_ID = /^manual-[a-z0-9-]{1,80}-x[+-]\d+y[+-]\d+b*$/;
const FRAME_TEXT = "floor frame: x, y metres on the floor (y up), z up, floor z = 0";

type Json = Record<string, unknown>;

interface PoiFile {
  version: 1;
  exported_by: string;
  scene: string;
  frame: { description: string };
  pois: Json[];
  rooms: Json[];
  search: { docs: Json[] };
  manual: { version: 1; rename: Json[]; delete: string[]; add: Json[]; rooms: Json[] };
  updated?: string;
}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function send(res: ServerResponse, status: number, body: Json): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sceneDir(root: string, scene: string): string {
  if (!SCENE_ID.test(scene)) throw new HttpError(400, "bad scene id");
  const dir = join(root, scene);
  if (!existsSync(dir) || !lstatSync(dir).isDirectory()) throw new HttpError(404, `no scene folder ${scene} (it must be a real folder, not a link)`);
  return dir;
}

function writeAtomic(path: string, data: string | Buffer): void {
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, data);
  renameSync(temp, path);
}

/** Where pois.json is really written: the file itself, or a link's target inside `linkRoot`. */
export function poiFilePath(dir: string, options: ApiOptions = {}): { path: string; linked: boolean } {
  const path = join(dir, "pois.json");
  if (!existsSync(path) && !lstatExists(path)) return { path, linked: false };
  if (!lstatSync(path).isSymbolicLink()) return { path, linked: false };
  const root = resolve(options.linkRoot ?? DEFAULT_LINK_ROOT);
  let target: string;
  try {
    target = realpathSync(path);
  } catch {
    throw new HttpError(409, "pois.json is a broken link");
  }
  if (!target.startsWith(root + sep)) throw new HttpError(409, `pois.json is a link outside ${root}; refusing to write through it`);
  return { path: target, linked: true };
}

function lstatExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** The scene's POI file, or a new one built from its nav_bundle.json. */
export function readPoiFile(dir: string, scene: string, options: ApiOptions = {}): PoiFile {
  const { path } = poiFilePath(dir, options);
  if (existsSync(path)) {
    const data = JSON.parse(readFileSync(path, "utf8")) as PoiFile;
    if (!Array.isArray(data.pois)) throw new HttpError(500, "pois.json has no pois list");
    data.search ??= { docs: [] };
    data.search.docs ??= [];
    // The pipeline's file has its own `manual` record ({unmatched}); add the manual-layer lists.
    const manual = (data.manual ?? {}) as Partial<PoiFile["manual"]>;
    data.manual = { ...manual, version: 1, rename: manual.rename ?? [], delete: manual.delete ?? [], add: manual.add ?? [], rooms: manual.rooms ?? [] } as PoiFile["manual"];
    return data;
  }
  const bundlePath = join(dir, "nav_bundle.json");
  if (!existsSync(bundlePath)) throw new HttpError(404, "scene has no nav_bundle.json");
  const bundle = JSON.parse(readFileSync(bundlePath, "utf8")) as { pois: Json[]; rooms: Json[]; search?: { docs: Json[] } };
  return {
    version: 1,
    exported_by: "gausswalk",
    scene,
    frame: { description: FRAME_TEXT },
    pois: bundle.pois,
    rooms: bundle.rooms,
    search: { docs: bundle.search?.docs ?? [] },
    manual: { version: 1, rename: [], delete: [], add: [], rooms: [] },
  };
}

function isVec(value: unknown, length: number): value is number[] {
  return Array.isArray(value) && value.length === length && value.every((v) => typeof v === "number" && Number.isFinite(v));
}

function checkPoi(poi: unknown): Json {
  if (!poi || typeof poi !== "object") throw new HttpError(400, "no poi");
  const p = poi as Json;
  if (typeof p.id !== "string" || !POI_ID.test(p.id)) throw new HttpError(400, "bad poi id");
  if (typeof p.label !== "string" || !p.label.trim() || p.label.length > 80) throw new HttpError(400, "bad poi label");
  if (!isVec(p.centre_m, 3)) throw new HttpError(400, "bad poi centre_m");
  if (p.kind !== "manual") throw new HttpError(400, "only manual POIs can be added");
  return p;
}

function decodeThumbnail(value: unknown): Buffer | null {
  if (value === undefined || value === null) return null;
  const match = typeof value === "string" ? /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(value) : null;
  if (!match) throw new HttpError(400, "thumbnail must be a JPEG data URL");
  const bytes = Buffer.from(match[1], "base64");
  if (bytes.length > MAX_THUMB || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new HttpError(400, "thumbnail is not a JPEG under 1 MB");
  return bytes;
}

/** Add one POI to the scene's pois.json. Returns the stored record. */
export function addPoiToFile(root: string, scene: string, body: Json, options: ApiOptions = {}): { poi: Json; file: string } {
  const dir = sceneDir(root, scene);
  const poi = { ...checkPoi(body.poi) };
  const target = poiFilePath(dir, options);
  const data = readPoiFile(dir, scene, options);
  if (data.pois.some((p) => p.id === poi.id)) throw new HttpError(409, `a POI with id ${poi.id} is already there`);

  const thumbnail = decodeThumbnail(body.thumbnail);
  if (thumbnail) {
    const thumbs = thumbsDir(dir, target);
    mkdirSync(thumbs, { recursive: true });
    writeAtomic(join(thumbs, `${poi.id}.jpg`), thumbnail);
    poi.thumbnail = `pois_thumbs/${poi.id}.jpg`;
  }

  data.pois.push(poi);
  const doc = body.search_doc as Json | undefined;
  if (doc && typeof doc === "object" && doc.id === poi.id) data.search.docs.push(doc);
  const centre = poi.centre_m as number[];
  data.manual.add.push({
    id: poi.id,
    label: poi.label,
    xy: [centre[0], centre[1]],
    category: typeof poi.category === "string" ? poi.category : "place",
    aliases: Array.isArray(poi.aliases) ? poi.aliases : [],
    size_m: (poi.box as { size_m?: number[] } | undefined)?.size_m ?? [0.8, 0.8, 1.0],
  });
  data.updated = new Date().toISOString();
  writeAtomic(target.path, `${JSON.stringify(data, null, 2)}\n`);
  return { poi, file: `${scene}/pois.json` };
}

/**
 * Folder for the pictures of added POIs. Next to the real pois.json; when that is a link's
 * target, `<scene>/pois_thumbs` is made a link to it so the pictures are served.
 */
function thumbsDir(dir: string, target: { path: string; linked: boolean }): string {
  const served = join(dir, "pois_thumbs");
  if (!target.linked) {
    if (existsSync(served) && !lstatSync(served).isDirectory()) throw new HttpError(409, "pois_thumbs is not a folder");
    return served;
  }
  const real = join(dirname(target.path), "pois_thumbs");
  mkdirSync(real, { recursive: true });
  // An empty folder left by an older version is replaced by the link.
  if (lstatExists(served) && !lstatSync(served).isSymbolicLink() && lstatSync(served).isDirectory() && readdirSync(served).length === 0) rmdirSync(served);
  if (!lstatExists(served)) symlinkSync(real, served);
  else if (!lstatSync(served).isSymbolicLink() || realpathSync(served) !== realpathSync(real)) throw new HttpError(409, "pois_thumbs exists and is not a link to the pictures next to pois.json");
  return real;
}

/** Remove a POI that was added through this API. */
export function removePoiFromFile(root: string, scene: string, id: string, options: ApiOptions = {}): boolean {
  const dir = sceneDir(root, scene);
  if (!POI_ID.test(id)) throw new HttpError(400, "only POIs added here can be removed");
  const target = poiFilePath(dir, options);
  if (!existsSync(target.path)) return false;
  const data = readPoiFile(dir, scene, options);
  const before = data.pois.length;
  data.pois = data.pois.filter((p) => p.id !== id);
  if (data.pois.length === before) return false;
  data.search.docs = data.search.docs.filter((d) => d.id !== id);
  data.manual.add = data.manual.add.filter((a) => a.id !== id);
  data.updated = new Date().toISOString();
  writeAtomic(target.path, `${JSON.stringify(data, null, 2)}\n`);
  rmSync(join(target.linked ? join(dirname(target.path), "pois_thumbs") : join(dir, "pois_thumbs"), `${id}.jpg`), { force: true });
  return true;
}

/**
 * Connect-style middleware for /api/pois. `root` is the asset folder (build/assets). Writes are
 * done one at a time so two quick adds cannot overwrite each other.
 */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * True for a request made on this machine: from a loopback address, to a localhost host name, and
 * not forwarded by a proxy or tunnel (ngrok connects from loopback but adds X-Forwarded-For and
 * keeps the public host name).
 */
export function isLocalRequest(req: IncomingMessage): boolean {
  const address = req.socket.remoteAddress ?? "";
  const loopback = address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
  const host = (req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
  const forwarded = req.headers["x-forwarded-for"] !== undefined || req.headers["x-forwarded-host"] !== undefined || req.headers.forwarded !== undefined;
  return loopback && LOCAL_HOSTS.has(host) && !forwarded;
}

export function poisApi(root: string, options: ApiOptions = {}) {
  const base = resolve(root);
  let queue: Promise<unknown> = Promise.resolve();

  return (req: IncomingMessage, res: ServerResponse, next: () => void): void => {
    const url = new URL(req.url ?? "/", "http://local");
    const match = /^\/api\/pois\/([^/]+)(?:\/([^/]+))?\/?$/.exec(url.pathname);
    if (!match) return next();
    const [, scene, id] = match.map((part) => (part === undefined ? part : decodeURIComponent(part)));
    if (!isLocalRequest(req)) {
      send(res, 405, { error: "adding places to the scene files works only on the machine that runs the site" });
      return;
    }

    const run = async () => {
      try {
        if (req.method === "POST" && !id) {
          const body = JSON.parse(await readBody(req)) as Json;
          send(res, 201, addPoiToFile(base, scene, body, options));
        } else if (req.method === "DELETE" && id) {
          send(res, 200, { removed: removePoiFromFile(base, scene, id, options) });
        } else {
          send(res, 405, { error: "use POST /api/pois/<scene> or DELETE /api/pois/<scene>/<id>" });
        }
      } catch (error) {
        const status = error instanceof HttpError ? error.status : error instanceof SyntaxError ? 400 : 500;
        send(res, status, { error: error instanceof Error ? error.message : String(error) });
      }
    };
    queue = queue.then(run, run);
  };
}
