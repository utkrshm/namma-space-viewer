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
  return {
    name: "local-assets",
    configureServer(server) {
      server.middlewares.use("/assets", serve);
      server.middlewares.use(api);
    },
    configurePreviewServer(server) {
      server.middlewares.use("/assets", serve);
      server.middlewares.use(api);
    },
  };
}

export default defineConfig({
  plugins: [localAssets()],
  // Aholo's worker and WASM sort files must keep their dist/ paths (Aholo getting-started docs).
  optimizeDeps: { exclude: ["@sparkjsdev/spark", "@manycore/aholo-viewer"] },
  // The app bundle goes to /app/ because /assets/* is the R2 scene route.
  build: { target: "es2022", assetsDir: "app", chunkSizeWarningLimit: 4000 },
  server: { allowedHosts: ALLOWED_HOSTS },
  preview: { allowedHosts: ALLOWED_HOSTS },
});
