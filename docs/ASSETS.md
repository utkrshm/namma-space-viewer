# Scene assets: contract between the builder and the viewer

`tools/build_scene.py` writes these files and `src/` reads them. Locally they live in
`build/assets/` and are served by Vite at `/assets/*`. In production they live in the R2
bucket and are served at the same `/assets/*` path by `functions/assets/[[path]].ts`.

```
assets/
  index.json                 scene list for the picker
  <id>/meta.json             placement, sizes and file names for one scene
  <id>/poses.json            capture camera path
  <id>/scene.sog             Gaussian splat (PlayCanvas SOG, all SH bands)
  <id>/capture.mp4           capture video for the web
  <id>/minimap.png           top-down plan
  <id>/walkable.png          where free fly may go (white): inside the building's outer walls
  <id>/poster.jpg            one capture frame (picker thumbnail, loader backdrop)
  <id>/nav_bundle.json       optional: POIs, rooms, walkable grid, search index (see below)
  <id>/thumbs/<poi id>.jpg   optional: POI thumbnails named by nav_bundle.json
```

## Coordinate frames

| Frame | Up | Units | Where it is used |
|---|---|---|---|
| SfM world | arbitrary | arbitrary | `scene.sog` (never re-encoded), source `cameras.json` |
| Aligned | +z, floor at z = 0 | camera heights | builder internals (same as spacegen's `scene_frame.json`) |
| Viewer | +y, floor at y = 0 | camera heights | everything the browser sees except the raw splat |

- **Camera height:** the median height of the capture phone above the floor, about 1.5 m.
  The scenes have no metric scale, so the viewer never shows lengths in metres.
- **Viewer from aligned:** `(x, y, z) → (x, z, −y)`. The aligned frame is also spun about
  up so the plan's long axis runs along viewer x, which gives a landscape minimap.
- **Up and floor:** taken from `scene_frame.json` when the run has one. Otherwise
  estimated: up is the cameras' mean up direction (−y in OpenCV axes), and the floor is
  the densest height band of opaque Gaussians below the lowest camera.
- **`meta.viewer_from_world`:** a row-major 4×4 that maps SfM world to viewer. The viewer
  sets it as the splat's `matrix`, so the splat is placed at runtime.

## `meta.json`

| Field | Meaning |
|---|---|
| `viewer_from_world` | 16 numbers, row-major (see above) |
| `splat` | `url`, `bytes`, `count`, `source_ply_bytes` |
| `video` | `url`, `bytes`, `width`, `height`, `fps`, `duration_s` of `capture.mp4` |
| `poses` | `url`, `count` |
| `start_t` | video time (s) the viewer opens on (`start_t` in `tools/scenes.toml`, else the first pose) |
| `minimap` | `url`, pixel `width`/`height`, and the viewer-space `x` and `z` ranges the image spans. Image right = +x, image down = +z. |
| `bounds` | 1st–99th percentile of opaque splat positions, viewer space |
| `walkable` | `url`, pixel `width`/`height`, viewer-space `x` and `z` ranges (same orientation as the minimap), allowed camera height range `y`, and `share` (allowed fraction of the grid). Built by `tools/walkable.py`. |
| `scene_frame_source` | where up/floor came from |
| `nav` | optional: `url` (`nav_bundle.json`), `bytes`, `version`. Present when the scene has a navigation bundle; without it the viewer shows no POIs, search or routes. |

## `poses.json`

`frames` is sorted by `t`. Each frame has:

| Field | Meaning |
|---|---|
| `t` | time in `capture.mp4` (and in the source video), seconds |
| `name` | source frame name (`00273.jpg`), or the bare pts for pts-timed clips |
| `p` | camera position, viewer space |
| `q` | camera orientation quaternion `(x, y, z, w)` in three.js camera axes (x right, y up, looking down −z) |
| `fov` | vertical field of view of the undistorted capture frame, degrees: `2·atan(H / 2fy)` |
| `aspect` | width / height of the undistorted capture frame |
| `split` | `train` or `val` (held out from splat training) |

These are the poses from the splat trainer's `cameras.json` (refined during training), not
the raw SfM poses, so they sit in the same frame as the splat.

## Video timeline

`capture.mp4` is the source video with these changes:

- rotated upright
- capped at 30 fps
- long side 1280 px
- H.264 with a keyframe every second
- `+faststart`

The `fps` filter keeps presentation times, so `t` (the source video's `timestamp_s`, or
`pts / 90000` for coorg) is the same moment in both files. `tools/check_video_sync.py` puts
source frames next to `capture.mp4` at each pose's `t` so you can check this by eye.

In the browser, the paused video reports the time of the frame it is showing through
`requestVideoFrameCallback` (`mediaTime`). "Follow capture" uses that time while paused,
so the render matches the displayed frame exactly.

## Navigation bundle

`nav_bundle.json` (schema `spacegen.nav_bundle`, version 1) is written by spacegen's
`scripts/export_viewer_bundle.py` (wrapper: `tools/add_nav_bundle.sh`). The viewer reads it
with `src/nav/kit/navkit.js` (a vendored copy of spacegen's `viewer_kit`; the full schema and the
API are in that kit's README). In short:

- `grid`: the walkable floor on a 5 cm grid, in run-length coded base64: cells with a clearance
  above 0 are walkable; obstacles (0.10 to 1.80 m high) are inflated by 0.25 m and space the
  capture never saw is blocked.
- `pois[]`: objects and manual names with `label`, `category`, `aliases`, `room`, `centre_m`,
  `box`, a `standing_point` (a walkable cell next to the object, where routes end) and a
  `thumbnail` path relative to the scene folder (`thumbs/<id>.jpg`).
- `rooms[]`: `label`, `polygon_m`, `area_m2`, `standing_point`.
- `search.docs[]`: the tokenised search index.
- `transforms`: `world_to_floor` (SfM world to the floor frame) and a copy of
  `viewer_from_world`.

### The floor frame and the match with the splat

| Frame | Axes and units | Used by |
|---|---|---|
| floor | x, y metres on the floor, z up, floor z = 0 | POIs, rooms, grid, routes, `pois_manual.json` |
| world | SfM / splat units | `scene.sog` before `viewer_from_world` |
| viewer | y up, floor y = 0, camera heights (about 1.5 m) | everything drawn in the browser |

`floor = (world - origin) @ rotation.T * metres_per_unit` (from the bundle), then
`viewer = viewer_from_world * world` with the matrix of **this scene's `meta.json`**. The viewer
always passes that matrix to the kit, so the two builders cannot disagree about the plan's spin.

**The bundle and the splat must come from the same run** (same SfM world): nothing in the
browser can tell otherwise. Check once per scene (the Node test does): the capture cameras
from `poses.json`, mapped to the floor frame, sit about 1.5 m high on `camera_path_xy_m`.

Routes and the guided walk are in metres under the assumption that the capture phone was 1.5 m
above the floor (`camera_height` of the scene frame). Distances shown in the UI are
therefore approximate by the error of that assumption.

### Building a scene with its bundle

```sh
uv run python -m tools.build_scene --config tools/scenes_r2.toml new-home-r2
tools/add_nav_bundle.sh new-home-r2 <run>/nav <run>/pois     # SPACEGEN=... PYTHON=... (see script)
npm run test:nav                                             # checks the bundle against the scene
```

`<run>/nav` holds `grid.json` + `grid.npz` (spacegen `scripts/navmap.py`), `<run>/pois` holds
`pois.json` + `thumbs/` (spacegen `scripts/pois.py`), both built from the same run as the splat.

### Manual names (`pois_manual.json`)

The viewer's "Edit names" mode stores renames and added places in `localStorage`
(`gausswalk.manual.<scene id>`) in the schema of spacegen's manual layer
(`spacegen/pois.py`): `{"version": 1, "rename": [{"id", "label", "aliases"}], "delete": [id],
"add": [{"label", "xy", "category", "aliases", "size_m"}], "rooms": [{"id", "label"}]}`,
with `xy` in floor metres. "Export" downloads it as `<scene>_pois_manual.json`; pass that file to
`scripts/pois.py --manual` to bake the names into the next build. Edits are per browser: they
are not part of the deployed assets.
