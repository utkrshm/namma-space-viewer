# Gausswalk

A web viewer for the Gaussian-splat digital twins built by the
[namma-space-iitb](../namma-space-iitb) pipeline (IIT Bombay Techfest '26). The splat fills the
whole window; a minimal interface floats over it. The look of the loading screen, the drag and
movement mechanics and the on-screen joystick follow the
[captures.studio showcase viewer](https://www.captures.studio/showcase/CoQICzAJ2MCmAoVxa91t),
in this site's own colours. The capture video is not shown.

- **Phone app (`?app=1`):** the page the Round 3 Android app opens in its WebView. It uses the same
  viewer and cards in a portrait layout (`src/app/app.css`). There is no header, scene picker, plan,
  capture-path bar or keymap, and the "use a desktop" screen is off.
  - **Start:** the walkable cell nearest the centre of the walkable floor (`src/map-start.ts`), level, at
    eye height.
  - **Streaming:** the splat streams as Aholo chunk LOD when the scene's `meta.json` has `lod`
    (`tools/build_lod.sh <scene>`: blocks that are never split vertically, 5 levels, the coarsest two
    always loaded). `?budget=` caps the splats drawn at once (default 1.2 M); blocks outside the view
    stay loaded within it (`?cull=1` unloads them).
  - **AR hand-off:** after a route is planned, "Navigate in AR" calls the app's `NammaAR.start(json)`
    with the route's end (floor frame, metres; `src/app/bridge.ts`).
  - **Fonts:** Geist is served from `public/fonts`, because the phone may not reach Google Fonts.
  - **Build and check:** `npx vite build --outDir build/app-dist` builds it for the laptop server
    (`spacegen.arnav.server --web build/app-dist --assets build/assets`). `node tools/app_check.mjs
    <scene> <out>` checks it at phone size. `?lod=1` streams the LOD on the desktop page too.
- **Loading:** a dark field of faint, twinkling dots, then a blurred dot mosaic of the scene's
  poster fading in, a thin progress bar and the percentage. No spinner and no spherical reveal;
  the screen fades out when the splat is ready (`src/ui/loader.ts`). As it fades, the splat
  appears from the camera outwards: a sphere grows over 2.2 s until it covers the scene, with a
  thin teal edge, and the labels fade in after it (`src/meshview/intro.ts`, Aholo renderer only).
- **Window size:** the floating parts scale with the window (CSS `zoom` by `--ui`, set in
  `src/main.ts`): 1 at 1440 × 900, 0.7 at 800 × 600, at most 1.25 on large screens. Below
  800 × 600 a "Please use Gausswalk on a desktop" screen covers the page (`src/ui/ui.css`).
- **Header:** brand, scene picker and the **See controls** button. When the page opens it stays
  until the first move (as the movement hint does); after that it hides about 3 s after a scene is
  ready and comes back while the pointer is at the very top edge of the
  window (a 6 px strip) or on the header. Both side columns move down with it (`src/ui/header.ts`).
- **Left column:** the Rooms and Walk to cards (folded to their title; click to open).
- **Scene boundaries:** free movement and guided walks stay inside the splat's building outline
  (`walkable.png`) and respect the collision mesh when available (`src/scene-boundary.ts`). If
  the outline cannot be loaded, the splat bounds contain movement. There is no fall or respawn
  at the edge.
- **Label visibility:** in-scene place and doorway labels require a clear line of sight through
  the mesh. Places remain available in search when their labels are hidden.
- **Editing places:** only for whoever opens the site with `?edit=<key>`, where the key is the
  `EDIT_TOKEN` secret of the Pages project (locally: `EDIT_TOKEN` in the environment or in
  `.dev.vars`, git-ignored). The page sends the key to `/api/edit` (`functions/api/edit.ts`), which
  compares it with the secret; the key itself is never in the site's code. Edit mode then lasts for
  that tab, and the key is removed from the address bar. In edit mode a label's menu offers
  Rename / Remove and `+` adds a place; otherwise it offers **Walk to** (plan the route and walk it),
  **Directions** (show the way and walk it yourself, see below) and **Plan path** (show the route in
  the Walk to card), and `+` does nothing (`src/edit-mode.ts`).
  Set or change the key with `npx wrangler pages secret put EDIT_TOKEN --project-name gausswalk`
  (and again with `--env preview` for previews); with no secret set, nobody can edit.
- **Movement hint:** every time the page is opened or reloaded, once the first scene is ready, a
  pill above the bottom bar says "Click to look around · W A S D or arrows to move · ? all
  controls". It fades on the first move or after 15 s (`src/ui/hint.ts`).
- **Right column:** the plan with your own pointer and view cone and, when a route is planned,
  the route in the route colour; no capture path, capture camera, room outlines or POI dots.
  Click a spot on it to get a small menu there, "Walk here" (or "Walk to <place>" near a place),
  "Directions here" (or "Directions to <place>") and "Jump here"; ↑ / ↓ and Enter choose; drag on
  it to move along under the pointer; Shift-click plans the walk at once.
  Over the plan a ring follows the pointer with the tip "Click a spot to walk or jump there", and
  the chosen spot keeps a pin while the menu is open (`src/minimap.ts`, `src/ui/plan-menu.ts`).
  The Walk to card points at it with "or click a spot on the plan", which flashes the plan. Nothing sits under it: the
  debugging panel (Mesh checkbox, Restore / Reset after edits, selected place card) was removed;
  the mesh wave is still reachable for checks as `gausswalk.poi.meshReveal`.
- **Route colour:** one constant, `ROUTE_COLOUR` in `src/nav/route-colour.ts`, used by the 3D
  ribbon (`src/nav/route-view.ts`), the plan (`src/nav/minimap-layer.ts`) and, through the CSS
  variable `--route` set from it in `src/main.ts`, the plan's legend.
- **See controls or `?`:** a card with the keymap, in groups (Movement, Capture path,
  Navigation, General). It rises into place while the view behind blurs a little
  (`src/ui/keymap.ts`, rows in `src/ui/keymap-data.ts`).
- **Search (`F`):** a search bar at the top; the view and the plan blur behind it. Each result
  has a 64 px picture (the pipeline's crop of a capture frame, or the splat render for places
  added here), the name and the room; 7 to 8 results show at once on a 16-inch laptop screen.
  ↑ / ↓ and Enter fly to a place (`src/ui/search.ts`). It forgives typos ("kichen",
  "projecter"), takes the word being typed as a prefix from its first letter, ignores missing
  or extra spaces ("tablelamp"), and knows everyday synonyms ("couch", "loo", "way out", "lift";
  the list is `src/poi/synonyms.ts`). When a result matched through a word that is not in its
  name (an alias, say), the caption names it (`matched "couch"`). Walk to uses the same search.
- **Walk to:** a search field with the same kind of results, smaller (38 px pictures, 46 px
  rows): picture, name, room. Choosing one plans the route (orange on the plan and in 3D);
  "Walk there" walks it and ends where the place is in clear view (`src/nav/route-panel.ts`,
  `src/nav/view-goal.ts`); "Show directions" shows the way instead (below).
- **Directions (you walk, the page shows the way):** offered wherever a walk is: "Show directions"
  in the Walk to card, "Directions here" on the plan's menu, "Directions" in a label's menu, and
  `nav:go` with `mode: "guide"` (the phone app's default stays `"walk"`). The route is drawn in 3D
  and on the plan but the camera stays yours: every control works, and the route is planned again
  from where you stand as you move (every 0.1 s and 2 cm), so its walked part disappears and its
  arrows lead on from your feet, the next 3 m brightest. A HUD at the top centre, between the side
  columns and under the header (above the joystick in the phone app), shows the place and its
  room, an arrow that turns with the camera and points along the route (1.75 m ahead, or at the
  next corner when nearer, never through a wall), the distance and walk time left, and the next
  instruction: "Turn left in 4 m", "Turn right", "Go straight", "Turn around" (facing more than
  120° away), "Take the stairs down in 6 m" or "Go down the slope" from the route's level changes
  (`src/nav/levels.ts`), and the drop warning when no level-safe route exists. Screen readers
  hear the instruction when it changes, not every distance tick. Arriving on foot shows "You have
  arrived at <place>"; **Walk me there** walks the rest, and a walk started from directions goes
  back to directions when any input stops it; **End** or `Esc` ends directions and drops the route
  (`src/nav/guidance.ts`, `src/nav/directions-hud.ts`, `src/nav/director.ts`).
- **When the scene blocks a walk:** a guided walk that the collider or the outline stops on a spot
  the navigation grid calls walkable is not a failure. The cells there are learned, taken out of
  every planner tier (the level-safe ones included), and the walk goes on along a route around
  them without a stop, at the height above the floor it started with; the walk is
  also planned again every 0.25 m and whenever the camera strays from its path. "There is no
  walkable way from here" shows only after every tier, every view-rule level and the place's
  standing point failed with the learned cells, from the nearest floor and from a 3 m snap; a
  contact that teaches nothing new ends the retries (`src/nav/blocked-cells.ts`,
  `src/nav/walk-splice.ts`). While you move on your own, a failed re-plan keeps the last route and
  the HUD says "Finding a way…" until the full search is done; that search waits until you stand
  still, so it never holds up your own moving.
- **Show / hide places (`P`):** the POI labels, the selected room outline and the doorway labels.
- **Add a place (`+`):** a small panel at the bottom left asks you to click anywhere in the
  scene, then for a name. The place is saved to the scene's `pois.json` (see below), with a
  picture cropped from the splat render around the click (`src/ui/add-hud.ts`, `src/poi/layer.ts`).
- **Bottom bar (follow the capture path):** full width, after captures.studio's video bar: a
  segmented progress line (one segment per stop, a stretch of the walk in one room) over
  previous / play / next and the time. Hovering the line thickens it and shows the room's
  picture and the time there; a click jumps. While the path plays and the pointer rests 3 s, the
  bar fades out; moving the pointer brings it back. `C` turns follow-path on and off, `Space`
  plays / pauses. The camera walks the capture path at the capture's speed in the full view. Any
  move or drag pauses; `Space` eases back onto the path (`src/path/`).
- **Joystick (bottom right, above the bar):** drag the knob to move (up / down = forward /
  back, left / right = sideways), as on captures.studio (`src/ui/joystick.ts`).
- **Collision:** a vertical capsule from 0.1 m above the floor to 0.3 m above the eye
  (`src/rooms/collision.ts`, merged from `vyas-round-2-collision`), so tables, sofas and walls
  stop the camera at any height. A move whose height change would carry the body into the mesh
  keeps its old height, and a camera placed by a fly-to or walk is pushed out of the mesh when
  free fly takes over. The height stays between the mesh floor and ceiling.

### Controls

| Keys | Free roam | While the path plays |
|---|---|---|
| Click | mouse look: the pointer is locked and moving the mouse turns the view; click again to get the pointer back (a click on a label opens its menu instead) | pauses the path, then looks around |
| Drag | look around: drag right = look right, down = look down; a drag over the full view height turns 360° | pauses the path, then looks around |
| `W` / `↑`, `S` / `↓` | move forward / back, level (the view's pitch is ignored; only `Q` / `E` change the height) | pauses the path, then moves |
| `A` / `←`, `D` / `→` | move left / right | same |
| `Q` / `E` | move up / down | same |
| `Shift` | 2.5× faster | same |
| Wheel | a fixed small level step forward / back per wheel event | same |
| `C` / `Space` | follow the capture path / play | leave the path / pause |
| `F` / `+` / `P` / `?` / `Esc` | search / add a place / show-hide places / controls / close | same |

The arrow keys move like `W` `A` `S` `D` (they no longer turn the view). `C` (capture path) was a free
key on both sites; `F` is the search. Moves and turns ease in and out with a critically damped spring (0.1 s, 0.05 s
while dragging), as camera-controls does on captures.studio. Free fly stops at the scene's mesh
walls (or inside the building outline when a scene has no mesh); see "Rooms, doorways and wall
collision" below.

### Where added places are saved

`+` sends the new place to `POST /api/pois/<scene>` (`server/pois-api.ts`), which the Vite
dev and preview servers run. Every scene has a `pois.json` (required; format and sources in
`docs/ASSETS.md`): a link from `build/assets/<scene>/pois.json` to a copy of the run's spacegen
POI file under `outputs/spacegen/r2/scene_pois/<scene>/`. The API appends the place there (it
writes through the link only into the source checkout's `outputs/`) and stores the picture in
`pois_thumbs/<id>.jpg` next to it, linked into the scene folder. The viewer takes all POIs from
`pois.json` on load, so the place is there after a reload and for anyone using this server. A place added here that is
removed with its label's menu is removed from the file (`DELETE /api/pois/<scene>/<id>`).
Renames, moves and deletions of pipeline POIs stay in the browser (localStorage), as before.

**On the deployed site** (Cloudflare Pages) there is no write endpoint: the request fails, the
place is kept in that browser's storage only, and the panel says so. It can be exported from
there. To publish added places, add them locally and run `npm run assets:upload -- <scene>`,
which uploads `pois.json` and `pois_thumbs/` with the scene. Format: `docs/ASSETS.md`.

### Run

```sh
npm install
npm run build && npx vite preview --port 4178     # or: npm run dev
# http://localhost:4178/#house  and  #room
```

Tests: `npm run test:poi`, `test:route`, `test:wave`, `test:poimenu`, `test:rooms`,
`test:poifile` (pois.json writing and reading, real HTTP server, links into outputs/),
`test:scenepois` (every scene's required pois.json, POIs from it, the build check), `test:path` (path stops on the
real capture paths, keymap content, easing). Browser check of this interface (real GPU):
`node tests/browser/gausswalk-check.mjs <scene> <out dir>`.

### Splat renderer: Aholo

The splat is drawn with Aholo (`@manycore/aholo-viewer`, MIT); Spark was removed from the site
(its old comparison is in `outputs/spacegen/r2/site_aholo/REPORT.md`). Aholo's canvas lies under a
transparent three.js canvas that draws everything else (labels, outlines, route, mesh) with the same camera, so the
controls, keys, follow-path, walk-to and collider are unchanged (`src/aholo/splat-layer.ts`,
`src/viewer.ts`). Settings: Compressed layout, SH 3, high-precision packing, source textures freed
after packing and no sorted repack (same pixels as Aholo's Quality First, 522 MiB of GPU memory
instead of 742 on New Home). For measurements the URL can change them: `taa=1`, `pack=super|sog`,
`sh=0..3`, `hp=0`, `repack=1`, `autofree=0`. `+` places the point on the scene mesh, not the splat (Aholo has no
public splat ray cast). Comparing settings: `tests/browser/aholo-compare.mjs`, `tools/side_by_side.py`,
`tools/photo_score.py`.

### Corridor (a live run)

`#corridor` is built from a 3DRef run that is still producing output, and refreshed by a watcher
(`tools/run_scene.py watch corridor`, see docs/ASSETS.md "Scenes from a live run"): new POI
detections reach `pois.json` within about 5 minutes, new stages rebuild the scene. Reload the page
to see them.

### Navigation collider (`collider.glb`)

Free fly and the route grid use the scene's `collider.glb` when it has one: our mesh combined
with Aholo's voxel collider (`uv run python -m tools.collider`, see docs/ASSETS.md).
`?collider=mesh` uses the mesh alone, as before. Check: `node --test tests/collider.test.mjs`.

### Older notes

The notes below describe parts that are unchanged (boundary, Walk to, rooms, POI data, stack,
deploy). Where they mention the capture video, Follow capture's frame guide or the Compare
wipe, those were removed from the page in this version.

- **Boundary:** free fly stays inside the building's outer walls and between floor and
  ceiling. The outline is built per scene by `tools/walkable.py` (`walkable.png`); clicking
  the minimap outside it jumps to the nearest point inside.
- **Walk to (navigation):** the "Walk to" card plans a route on the scene's navigation grid
  (`nav_bundle.json`, see `docs/ASSETS.md`) from where you stand to a place from the list, or to a
  point on the plan (click it and choose "Walk here", or Shift-click it). The route is drawn as an
  orange ribbon in the 3D view, with its length, walk time at 1.2 m/s and turn-by-turn steps.
  "Walk there" moves the camera along it and turns it to face the object at the end, keeping the
  height above the floor the camera had when the walk began. Any key,
  drag, wheel, plan click or mode change stops the walk where it is. Code: `src/nav/`.
  On scenes with levels (a stage, tiered seating: local floors, `docs/ASSETS.md`) routes change
  level only where a person can, on stairs, ramps and steps up to 0.4 m: from the stage a route
  first goes to the stairs and down them. The steps then say where, e.g. "Go down the stairs
  (0.9 m)" (`src/nav/levels.ts`).
  Tests: `npm run test:route`, `test:levels`, `test:guidance`, `test:replan`; browser checks:
  `node tools/browser_check.mjs <scene> <out dir>`, `node tests/browser/directions-check.mjs <scene> <out dir> [--app]`.
- **Scene picker:** in the header. The URL hash (`#house`) links straight to a scene;
  with no hash the viewer opens SJT 4th floor (`DEFAULT_SCENE` in `src/main.ts`).

| Scene | Splats | Splat download (SOG) | Source PLY | Web video |
|---|---|---|---|---|
| Apartment 1 | 2.50M | 30.6 MB | 619 MB | 7:41, ~120 MB |
| Apartment 2 | 0.49M | 9.7 MB | 122 MB | 3:35, ~56 MB |
| Hostel Room 1 | 1.50M | 21.9 MB | 372 MB | 0:42, 13 MB |
| Hostel Room 2 | 1.50M | 20.9 MB | 372 MB | 2:24, 36 MB |

All assets together are about 306 MB, well inside R2's free 10 GB.

Sources (set in `tools/scenes.toml`): the measured `splat/` result of each spacegen run,
not `fill/` or `blocks/merged`, since fidelity is what is being judged. Apartment 2 uses the
pruned PLY from `results/coorg_bnb/scene_ply_parts` (with view-dependent colour), not
`scene.splat`, which drops it.

## Rooms, doorways and wall collision

`src/rooms/` (pure logic in `model.ts`, `collision.ts`; DOM and three.js in `panel.ts`, `layer.ts`, `mesh.ts`).

- **Rooms card** (top of the right column): a dropdown of the rooms (`Room A`, `Room B`, ...; the
  backend numbers them by area, largest first and guesses no names). Selecting one outlines it on
  the plan and in the 3D view and flies the camera there. **Rename** names the room ("Bedroom 1");
  names live in `PoiEdits.rooms` (localStorage, same key as the POI edits), show in the dropdown
  and the search, and are written to the exported POI JSON as the room's `label`
  (`id` stays `Room B`; `manual.rooms` lists `{at, label}` for the backend's manual layer).
- **Pictures**: a sideways-scrolling strip of up to 12 small frames taken inside the room
  (`rooms[].room_images` of the bundle, thumbnails under `room_thumbs/`), each with its video time.
- **Doorway markers**: one label at the centre of each `doorways[]` entry of the bundle
  (`centre_m` floor metres, `width_m`, the two room ids), 1.2 m above the floor, "Room A <-> Room B"
  with the user's names.
- **Mesh collision**: when the bundle has `mesh` (a GLB in the floor frame, z up) the camera is a
  vertical body (radius 0.1 m, from 0.1 m above the floor to 0.3 m above the eye) that is pushed
  sideways out of the mesh's triangles, so walls, tables and chairs stop it at any height and it
  cannot step over a table top or a chair back. It slides along surfaces. The floor and ceiling
  limits still apply. The splat stays the picture. Without `mesh` the building outline
  (`walkable.png`) is used as before. The GLB is placed with the nav kit's floor -> viewer matrix.
  The contract is in `docs/ASSETS.md`.
- Tests: `npm run test:rooms` (real New Home bundle and mesh; set `ROOMS_BUNDLE` to the bundle
  folder), `npm run test:collision` (the body against tables, a chair and a wall on the real mesh),
  browser check `tests/browser/collision-check.mjs` (real Chrome, walks into a table), and
  `tests/browser/rooms-check.mjs`.

## Stack

- [Aholo](https://www.npmjs.com/package/@manycore/aholo-viewer) 1.16 draws the splat, under a
  three.js canvas for the overlays. WebGPU is not required.
- Splats are stored as PlayCanvas **SOG**, which keeps every spherical-harmonic band
  (view-dependent colour) at about 1/18 of the PLY size.
- Vite + TypeScript, with no UI framework.
- Hosting: **Cloudflare Pages** serves the site, **R2** stores the assets, and a Pages
  Function (`functions/assets/[[path]].ts`) serves R2 at `/assets/*` with Range support.
  No custom domain is needed.

```
tools/            offline asset builder (Python, uv); reads ../namma-space-iitb, never writes it
  scenes.toml     which run/PLY/cameras/video makes each scene
  build_scene.py  PLY → SOG, poses → viewer space, minimap, web video, meta.json
  walkable.py     building outline (outer walls) that bounds free fly
  check_video_sync.py  contact sheet: source frame vs web video at each pose time
  upload_r2.sh    build/assets → R2
functions/        Cloudflare Pages Function serving R2 at /assets/*
src/
  main.ts         page wiring: picker, loading, modes, video, HUD
  limitations/    optional limitations / future-scope panel (content.ts holds the text)
  viewer.ts       Aholo splat under a three.js overlay, one splat loaded at a time
  controls.ts     WASDQE + arrow-key turning + mouse-look fly controls (pointer lock; drag on touch)
  walkable.ts     keeps free fly inside the building's outer walls
  capture-track.ts  video time → interpolated capture camera
  minimap.ts      plan view, markers, click to move
  assets.ts       asset types and loaders (contract: docs/ASSETS.md)
```

## Build the scene assets

Needs `uv`, `node`, `ffmpeg`, and the `namma-space-iitb` checkout next to this repo.

```sh
npm install
uv sync
uv run python -m tools.build_scene                 # all scenes → build/assets/
uv run python -m tools.build_scene hostel-1       # one scene
uv run python -m tools.check_video_sync hostel-1  # → build/checks/hostel-1_video_sync.jpg
```

The PLY → SOG step takes about 4 minutes per scene on CPU and is skipped when
`scene.sog` already exists. Delete it to rebuild.

## Points of interest (POIs)

Each scene's POIs come from its required `pois.json`; `nav_bundle.json` (from
`tools/add_nav_bundle.sh`) gives the walkable grid, rooms and doorways (metres on the floor).
The viewer shows a label per POI in the 3D view, a menu
on click (rename, remove), a card with photo, room, type and confidence, and the `F` search
that flies the camera to the match ("bed", "sofa in bedroom"; synonyms and room names count).

Manual tagging:

- **Add (`+`):** click the scene where it goes (a ray cast against the scene's mesh), type a name, Enter. It is
  saved to the scene's `pois.json` through the local server (see "Where added places are
  saved"); on a static host it stays in the browser.
- **Rename / Move / Delete** on the card work for pipeline POIs too. They are saved as patches
  over the pipeline's POI, never overwriting it; **Undo edits** and **Restore deleted** revert.
- These edits are kept in this browser's `localStorage` per scene. **Export** writes
  `<scene>-pois.json` (including the places in `pois.json`), **Import** reads it back.

The code is in `src/poi/`: `model.ts` (data model and edit operations, no DOM), `io.ts`
(export, import, storage), `search.ts` (ranking), `fuzzy.ts` (typo scores), `synonyms.ts` (synonym
table), `fly.ts` (camera move), `panel.ts` (DOM),
`layer.ts` (wiring to the viewer), `persist.ts` (the scene's pois.json). Tests: `npm run test:poi` (real bundles, see the header of
`tests/poi.test.mjs`), `npm run test:search` (typos, synonyms, ranking); `tests/browser/poi-check.mjs` drives real Chrome end to end.

## Source files

`sources/` (gitignored) holds symlinks to the original captures and full-size splats in
`../namma-space-iitb`: `sources/videos/<id>.mp4` and `sources/splats/<id>.ply`. Apartment 2's
PLY points at the reassembled copy in `build/cache/`, and its split parts are linked
alongside. These are the inputs; the viewer only serves the converted files in
`build/assets/`.

## Run locally

```sh
npm run dev          # http://localhost:5173, assets served from build/assets/
```

## Deploy (Cloudflare Pages + R2)

One-time setup:

```sh
npx wrangler login
npx wrangler r2 bucket create gausswalk-scenes
npx wrangler pages project create gausswalk --production-branch main
```

### Automatic (GitHub Actions)

Every push deploys: `main` to production (`gausswalk.pages.dev`), any other branch to a preview
at `<branch>.gausswalk.pages.dev` (`.github/workflows/deploy.yml`: `npm ci`, type-check and build,
`npm run test:ci`, then `wrangler pages deploy`). A push to `main` that changes `build/assets/`
also uploads the changed files to R2 (`.github/workflows/assets.yml`); its "Run workflow" button
uploads every file. Previews share production's R2 bucket, so only `main` uploads assets. It never
uploads `<scene>/pois.json` or `pois_thumbs/`: places are edited live in R2, so R2 has the newest
copy. To bring those edits into git, download them (`npx wrangler r2 object get
gausswalk-scenes/<scene>/pois.json --remote --file build/assets/<scene>/pois.json`).

Both need, under the repository's **Settings → Secrets and variables → Actions**:

- secret `CLOUDFLARE_API_TOKEN`: an API token (Cloudflare dashboard → My Profile → API Tokens →
  Create custom token) with **Account → Cloudflare Pages → Edit** and **Account → Workers R2
  Storage → Edit**, for this account;
- variable `CLOUDFLARE_ACCOUNT_ID`: the account ID (`npx wrangler whoami`).

`npm run test:ci` runs the suites that need nothing outside this repository. `test:nav` and
`test:scenepois` are left out: they read pipeline outputs on the build machine, and `test:nav`
has two failing height checks on the current scenes.

### By hand

```sh
npm run assets:upload                # or: npm run assets:upload -- hostel-1
npm run build && npx wrangler pages deploy dist
```

The R2 binding (`SCENES` → `gausswalk-scenes`) is declared in `wrangler.toml`. For a
Pages project with a `wrangler.toml`, that file is the source of truth for bindings, so
you don't set them in the dashboard. If the deployed site returns 500 on `/assets/*`,
check **Pages → gausswalk → Settings → Bindings** for `SCENES`. To make the site
private, add a Cloudflare Access application on the `*.pages.dev` hostname with an email
one-time-PIN policy.

The site is then at `https://gausswalk.pages.dev`. Cloudflare's own Git integration cannot be
switched on for this project: it was created by direct upload (`wrangler pages deploy`), and
Cloudflare does not convert such projects, hence the GitHub Actions workflow above.

## Notes

- Scenes have no metric scale. Lengths are in camera heights (about 1.5 m), so speeds
  feel the same in every scene and no distances are shown in metres.
- The capture video is the raw phone frame and the render uses the undistorted camera,
  so edges can differ by a few pixels in Compare mode.
- Loading over a 25 Mbps link (Chromium network throttling): Apartment 1 cold start 14 s,
  switching to Hostel Room 2 in 9 s. Both are close to the splat's raw download time. The video
  fetches only its header until the splat has loaded, then buffers.
- Each scene opens at `start_t` (a pose chosen to show the room well), in Follow capture.
- Frame rate on an Intel Iris Xe (integrated) laptop GPU at 1600×900: 50–110 fps for the
  1.5M-splat rooms, about 120 fps for Apartment 2 (0.49M), and about 25 fps for Apartment 1 (2.5M).
  A discrete GPU is comfortably faster.

## Verification record (31 Oct 2026)

- **Video timing:** `tools/check_video_sync.py` for all four scenes. At each of six
  poses, the source frame and `capture.mp4` at that pose's `t` show the same moment.
  This includes Apartment 2's variable-frame-rate video and Apartment 1's 120 fps source.
- **Render at pose:** headed Chromium on the Iris Xe, Follow capture with the Compare wipe
  at 50 %, one pose per scene:
  - Hostel Room 2, 1:10 and 1:40 (desk, wardrobe and bed)
  - Hostel Room 1, 0:16 (wardrobe and door)
  - Apartment 1, 4:19 (living room to corridor)
  - Apartment 2, 2:18 (sofa)

  In all of these the render continues the video across the wipe line with no visible
  offset in position, rotation or field of view.
- **Pages Function:** `wrangler pages dev` with local R2. Returns 200 with
  `Accept-Ranges`, 206 with the correct `Content-Range` for `bytes=a-b`, `bytes=-n` and
  `bytes=a-`, 200 for HEAD, 404 for a missing key, and serves the app bundle from `/app/`.
- **Scene switching:** Hostel Room 2 → Apartment 1 → Apartment 2 → Hostel Room 2 in one session through the picker.
  Each switch resets the render, plan, video and Follow mode. JS heap and frame rate
  return to their earlier values after leaving Apartment 1 (Hostel Room 2 79 fps before, 80 after).
- **Not tested:** a real Cloudflare deployment (no account access), Safari and Firefox,
  and touch input on a phone. The phone layout was only checked in a 390×844 viewport
  screenshot.
