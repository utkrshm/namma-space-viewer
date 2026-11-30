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
- **Points of interest:** scenes with a navigation bundle (`nav_bundle.json`, see
  `docs/ASSETS.md`) show labelled markers on objects and rooms. Labels are decluttered: the
  nearest ones in your own room get a text label, the rest are dots that fade with
  distance. Hover highlights a marker; a click opens a card with the name, room, thumbnail,
  distance in metres and a **Go** button. Clicking the floor names the room under the
  pointer (name, area, the places in it). While the mouse is captured (free fly), a crosshair
  appears and a click acts on the marker nearest the centre.
- **Search:** press `/`, type. Results update as you type, for rooms and objects, with
  synonyms, sizes ("3 seater sofa"), typos ("refridgerator") and place phrases ("sofa in
  living room"). Arrow keys and Enter choose; the camera flies there (1 to 2 s, eased, along the
  walkable route so it does not cut through walls) and the card opens. Matching markers stay
  on while the rest fade to dots.
- **Navigation:** **Go** plans a route on the walkable grid from where you stand (snapped to
  the nearest floor cell) to the place's standing point, draws it on the floor (ribbon and a
  beacon), and lists length, time on foot (1.2 m/s) and turn-by-turn steps. **Start walk**
  moves the camera along it at walking pace at eye height, looking ahead, and turns to face the
  place on arrival. Pause or cancel any time; any movement key, the wheel or mouse look takes
  the camera back. If no route exists the panel says why (no floor next to the place, not
  connected to where you are, you are outside the mapped floor).
- **Walk mode (`G`):** an optional switch next to the free-fly boundary. The camera stays at
  eye height on the walkable floor and slides along furniture and walls (the grid of the nav
  bundle). Off by default; free fly keeps the building-outline boundary. The grid only covers
  what the capture saw, so walk mode can feel tight in sparsely filmed areas.
- **Edit names:** a switch in the bottom bar. With it on, the card has a name field (rename a
  place or a room), a delete link, and on a floor click an "add a named place here" field, for
  names no detector can know ("Meeting Room A"). Edits persist in `localStorage` per scene;
  Export downloads them as `pois_manual.json` (the pipeline's manual layer, passed to
  `scripts/pois.py --manual` to bake them into the next build), Import reads such a file.
- **Scene picker:** loads one of the four scenes. The URL hash (`#hostel-1`) links
  straight to a scene; with no hash the viewer opens Apartment 1 (`DEFAULT_SCENE` in `src/main.ts`).

Round 2 scenes built from the `new_home_r2` and `vyas_room_r2` runs (with navigation) are in
`tools/scenes_r2.toml`: **New Home (Round 2)** and **Hostel Room (Round 2)**.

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
  nav/            points of interest, search and routes (see below)
  capture-track.ts  video time → interpolated capture camera
  minimap.ts      plan view, markers, click to move; takes an overlay layer
  assets.ts       asset types and loaders (contract: docs/ASSETS.md)
```

### `src/nav/`

```
kit/              spacegen's viewer_kit, vendored unmodified: navkit.js (search, pick, routes, walk,
                  collision, frames) and navkit-three.js (route ribbon, beacon); no dependencies
index.ts          NavSystem: wires everything to the viewer, one scene at a time
markers.ts        POI labels projected over the view, declutter, hover
card.ts           info card (POI, room, floor point) and its edit fields
search.ts         search box and results
director.ts       eased fly-to and the guided walk (takes the camera, gives it back on input)
route-view.ts     ribbon and beacon; development check that routes stay on walkable cells
route-panel.ts    steps, length, time, Start / Pause / Cancel, "no route" message
floor-walker.ts   walk mode (a Mover for FlyControls)
minimap-layer.ts  POI dots, room names and the route on the plan
room-highlight.ts outline of the selected room
edits.ts          manual names: localStorage, pois_manual.json schema, applying them to the kit
```

The kit never touches the DOM or the camera; the modules above do. A scene without
`nav` in its `meta.json` has none of this UI.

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
`scene.sog` already exists. Delete it to rebuild. Without an `ffmpeg` binary the video and
poster steps use PyAV (`tools/video_av.py`; run the builder with an interpreter that has `av`).

Scenes of the Round 2 runs are in a second file, with their navigation bundle added afterwards
from the **same run** as the splat:

```sh
uv run python -m tools.build_scene --config tools/scenes_r2.toml new-home-r2
SPACEGEN=../namma-space-iitb/spacegen PYTHON=python3 \
  tools/add_nav_bundle.sh new-home-r2 <run>/nav <run>/pois   # nav_bundle.json + thumbs/, meta.json "nav"
npm run test:nav                                             # bundle checks against the scene
```

`<run>/nav` and `<run>/pois` are the outputs of spacegen's `scripts/navmap.py` and
`scripts/pois.py`; `docs/ASSETS.md` explains the bundle and the frames.

## Source files

`sources/` (gitignored) holds symlinks to the original captures and full-size splats in
`../namma-space-iitb`: `sources/videos/<id>.mp4` and `sources/splats/<id>.ply`. Apartment 2's
PLY points at the reassembled copy in `build/cache/`, and its split parts are linked
alongside. These are the inputs; the viewer only serves the converted files in
`build/assets/`.

## Run locally

```sh
npm run dev          # http://localhost:5173, assets served from build/assets/
npm run build        # type check (tsc) and production bundle
npm run test:nav     # Node tests of the navigation data of every built scene
```

In development, every planned route is checked against the walkable grid and the console
reports any point on a blocked cell.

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
  feel the same in every scene. The navigation UI shows metres anyway (distances, route
  length, walking time), assuming the phone was held 1.5 m above the floor; treat them as
  approximate.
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
