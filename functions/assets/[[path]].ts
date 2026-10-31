// Serves /assets/<key> from the R2 bucket bound as SCENES (see wrangler.toml).
//
// Supports Range requests (206 + Content-Range), which the video element needs to seek
// and the splat loader uses to stream, and conditional requests (304 on a matching ETag).

interface Env {
  SCENES: R2Bucket;
}

// File names are not content-hashed, so re-uploaded assets must not be cached for long.
const LONG_CACHE = "public, max-age=3600";
const SHORT_CACHE = "public, max-age=300";

function cacheControl(key: string): string {
  return key.endsWith(".json") ? SHORT_CACHE : LONG_CACHE;
}

const TYPES: Record<string, string> = {
  json: "application/json",
  mp4: "video/mp4",
  png: "image/png",
  jpg: "image/jpeg",
  sog: "application/octet-stream",
};

function keyOf(params: Record<string, string | string[]>): string {
  const path = params.path;
  return Array.isArray(path) ? path.join("/") : path;
}

function baseHeaders(object: R2Object, key: string): Headers {
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  if (!headers.has("content-type")) {
    headers.set("content-type", TYPES[key.split(".").pop() ?? ""] ?? "application/octet-stream");
  }
  headers.set("etag", object.httpEtag);
  headers.set("accept-ranges", "bytes");
  headers.set("cache-control", cacheControl(key));
  return headers;
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env, params }) => {
  const key = keyOf(params);
  const object = await env.SCENES.get(key, {
    range: request.headers,
    onlyIf: request.headers,
  });

  if (object === null) {
    return new Response("Not found", { status: 404 });
  }

  const headers = baseHeaders(object, key);
  if (!("body" in object)) {
    return new Response(null, { status: 304, headers });
  }

  const range = object.range as { offset?: number; length?: number; suffix?: number } | undefined;
  if (!request.headers.has("range") || range === undefined) {
    headers.set("content-length", String(object.size));
    return new Response(object.body, { status: 200, headers });
  }

  const offset = range.suffix !== undefined ? object.size - range.suffix : (range.offset ?? 0);
  const length = range.suffix !== undefined ? range.suffix : (range.length ?? object.size - offset);
  headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${object.size}`);
  headers.set("content-length", String(length));
  return new Response(object.body, { status: 206, headers });
};

export const onRequestHead: PagesFunction<Env> = async ({ env, params }) => {
  const key = keyOf(params);
  const object = await env.SCENES.head(key);
  if (object === null) {
    return new Response(null, { status: 404 });
  }

  const headers = baseHeaders(object, key);
  headers.set("content-length", String(object.size));
  return new Response(null, { status: 200, headers });
};
