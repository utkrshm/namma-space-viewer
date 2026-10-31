import { defineConfig, type Plugin } from "vite";
import sirv from "sirv";

// In development the scene assets are served from build/assets/ at /assets/*, the same
// path the Cloudflare Pages Function serves them from R2 in production, so asset URLs are
// identical in both. sirv answers Range requests (needed for video seeking).
function localAssets(): Plugin {
  const serve = sirv("build/assets", { dev: true, etag: true });
  return {
    name: "local-assets",
    configureServer(server) {
      server.middlewares.use("/assets", serve);
    },
    configurePreviewServer(server) {
      server.middlewares.use("/assets", serve);
    },
  };
}

export default defineConfig({
  plugins: [localAssets()],
  optimizeDeps: { exclude: ["@sparkjsdev/spark"] },
  // The app bundle goes to /app/ because /assets/* is the R2 scene route.
  build: { target: "es2022", assetsDir: "app", chunkSizeWarningLimit: 4000 },
});
