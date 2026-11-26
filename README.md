# Gausswalk

A web viewer for the Gaussian-splat digital twins built by the
[namma-space-iitb](../namma-space-iitb) pipeline (IIT Bombay Techfest '26). Each splat is
shown next to the phone video it was reconstructed from, so you can judge how faithful the
reconstruction is.

- **Free fly (default):** each scene opens free-roaming, starting from the capture camera at
  the scene's `start_t`. `W A S D` to move, `Q` / `E` for down / up, arrow keys to turn and look up / down,
  `Shift` for faster,
  mouse wheel to step forward or back. Click the 3D view once to capture the mouse, then
  move it to look around without holding a button (the cursor is hidden); `Esc` gives the
  cursor back. On touch screens, drag to look.
- **Boundary:** free fly stays inside the building's outer walls and between floor and
  ceiling. Interior walls, doorways and furniture do not block it; moving into an outer
  wall slides along it. The outline is built per scene by `tools/walkable.py`
  (`walkable.png`); clicking the minimap outside it jumps to the nearest point inside.
- **Follow capture:** the splat camera follows the solved pose of the frame the video is
  showing, with the capture's field of view and a portrait frame guide. Play, scrub or step
  pose by pose (`,` / `.`). **Compare** wipes the real video frame over the render.
  Any navigation input leaves Follow mode. `F` toggles between the two modes.
- **Plan:** a top-down map of the splat with the capture path (dashed), the capture camera
  (amber) and you (teal, with your view cone). Click or drag on it to move there.
- **Limitations (currently off):** a button at the top right of the 3D view opens a panel for the current
  scene. It explains, in plain language, what looks wrong (stretching, holes, reflections),
  why, and what would fix it, with "Show in video" links to each spot. It floats over the
  view, so the page stays one screen. Edit the text in `src/limitations/content.ts`. To
  switch it on or off, uncomment or comment the `void import("./limitations")…` line in
  `src/main.ts`.
- **Walk to (navigation):** the "Walk to" card plans a route on the scene's navigation grid
  (`nav_bundle.json`, see `docs/ASSETS.md`) from where you stand to a place from the list, or to a
  point on the plan (switch on "Pick on plan", or Shift-click the plan; a click near a place marker
  chooses that place). The route is drawn on the plan and as an orange ribbon in the 3D view, with
  its length, walk time at 1.2 m/s and turn-by-turn steps. "Walk there" moves the camera along it,
  turns it to face the object at the end and shows an arrival card. Any key, mouse look, wheel,
  plan click or mode change stops the walk where it is. Code: `src/nav/` (`planner.ts`,
  `floor-walker.ts`, `route-view.ts`, `minimap-layer.ts`, `route-panel.ts`, `director.ts`).
  Tests: `npm run test:route`; browser check: `node tools/browser_check.mjs <scene> <out dir>`.
- **Scene picker:** loads one of the four scenes. The URL hash (`#hostel-1`) links
  straight to a scene; with no hash the viewer opens Apartment 1 (`DEFAULT_SCENE` in `src/main.ts`).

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

- [Spark](https://sparkjs.dev) 2.3 (World Labs) on three.js. It uses WebGL2, which works
  in every current browser. WebGPU is not required.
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
  viewer.ts       three.js + Spark, one splat loaded at a time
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

A scene built with `tools/add_nav_bundle.sh` has a `nav_bundle.json` (the pipeline's POIs and
rooms, in metres on the floor). The viewer then shows a label per POI in the 3D view and a dot
on the plan, a card on click (photo, room, type, confidence), and a search box that flies the
camera to the match ("bed", "sofa in bedroom"; synonyms and room names count).

Manual tagging, in the panel at the top left of the 3D view:

- **Add POI:** click the scene where it goes (Spark's splat raycast), type a name, Enter.
- **Rename / Move / Delete** on the card work for pipeline POIs too. They are saved as patches
  over the pipeline's POI, never overwriting it; **Undo edits** and **Restore deleted** revert.
- Edits are kept in this browser's `localStorage` per scene. **Export** writes
  `<scene>-pois.json`, **Import** reads it back. Nothing is sent to a server.

The code is in `src/poi/`: `model.ts` (data model and edit operations, no DOM), `io.ts`
(export, import, storage), `search.ts` (ranking), `fly.ts` (camera move), `panel.ts` (DOM),
`layer.ts` (wiring to the viewer). Tests: `npm run test:poi` (real bundles, see the header of
`tests/poi.test.mjs`); `tests/browser/poi-check.mjs` drives real Chrome end to end.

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

Then, and again whenever the assets change:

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

The site is then at `https://gausswalk.pages.dev`. Connecting the GitHub repo
in Pages instead of `wrangler pages deploy` also works: use build command
`npm run build` and output directory `dist`.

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
