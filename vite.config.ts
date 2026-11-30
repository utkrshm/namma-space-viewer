import { existsSync, readFileSync } from "node:fs";
import { timingSafeEqual, createHash } from "node:crypto";
import { defineConfig, type Plugin } from "vite";
import sirv from "sirv";
import { poisApi } from "./server/pois-api.ts";

const ASSETS = "build/assets";
// Hosts besides localhost that may reach the dev and preview servers (the ngrok tunnel).
const ALLOWED_HOSTS = ["paced-cabana-phrase.ngrok-free.dev"];

// In development the scene assets are served from build/assets/ at /assets/*, the same
// path the Cloudflare Pages Function serves them from R2 in production, so asset URLs are
// identical in both. sirv answers Range requests (needed for video seeking).
// /api/pois writes POIs added in the viewer into build/assets/<scene>/pois.json (local only;
// see server/pois-api.ts). JSON is served without caching so a reload sees new POIs.
function localAssets(): Plugin {
  const serve = sirv(ASSETS, {
    dev: true,
    etag: true,
    setHeaders: (res, path) => {
      if (path.endsWith(".json")) res.setHeader("Cache-Control", "no-store");
    },
  });
  const api = poisApi(ASSETS);
  const edit = editCheck();
  return {
    name: "local-assets",
    configureServer(server) {
      server.middlewares.use("/assets", serve);
      server.middlewares.use(api);
      server.middlewares.use("/api/edit", edit);
    },
    configurePreviewServer(server) {
      server.middlewares.use("/assets", serve);
      server.middlewares.use(api);
      server.middlewares.use("/api/edit", edit);
    },
  };
}

/**
 * POST /api/edit for local runs, as functions/api/edit.ts does in production: 204 when the
 * X-Edit-Key header is the EDIT_TOKEN from the environment or from .dev.vars (wrangler's file for
 * local secrets, git-ignored), else 401. Without a key set, edit mode is off locally too.
 */
function editCheck(): (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void {
  const fromFile = existsSync(".dev.vars") ? /^EDIT_TOKEN\s*=\s*"?([^"\n]*)"?\s*$/m.exec(readFileSync(".dev.vars", "utf8"))?.[1] : undefined;
  const secret = process.env.EDIT_TOKEN ?? fromFile ?? "";
  const digest = (text: string) => createHash("sha256").update(text).digest();
  return (req, res) => {
    const given = String(req.headers["x-edit-key"] ?? "");
    const ok = req.method === "POST" && !!given && !!secret && timingSafeEqual(digest(given), digest(secret));
    res.statusCode = ok ? 204 : req.method === "POST" ? 401 : 405;
    res.setHeader("Cache-Control", "no-store");
    res.end();
  };
}

export default defineConfig({
  plugins: [localAssets()],
  // Aholo's worker and WASM sort files must keep their dist/ paths (Aholo getting-started docs).
  optimizeDeps: { exclude: ["@manycore/aholo-viewer"] },
  // The app bundle goes to /app/ because /assets/* is the R2 scene route.
  build: { target: "es2022", assetsDir: "app", chunkSizeWarningLimit: 4000 },
  server: { allowedHosts: ALLOWED_HOSTS },
  preview: { allowedHosts: ALLOWED_HOSTS },
});
