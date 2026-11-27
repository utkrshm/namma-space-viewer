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
  <id>/poster.jpg            one capture frame (picker thumbnail, loader dot mosaic)
  <id>/nav_bundle.json       POIs, rooms, doorways, walkable grid (tools/add_nav_bundle.sh)
  <id>/thumbs/, room_thumbs/ pictures of the POIs and rooms (crops of capture frames)
  <id>/pois.json             optional: the scene's POI file, written by the viewer's + key
  <id>/pois_thumbs/<id>.jpg  pictures of POIs added in the viewer (crops of the splat render)
```

## `pois.json` (POIs added in the viewer)

Written only by `server/pois-api.ts` (the `/api/pois` endpoint of the Vite dev and preview
servers). On the first add it is created from the scene's `nav_bundle.json`; every add appends:

| Key | Content |
|---|---|
| `version`, `exported_by`, `scene`, `frame` | as in the viewer's export; `frame` is the floor frame (x, y metres on the floor, z up) |
| `pois` | the pipeline's POIs followed by the added ones (same record shape, `kind: "manual"`, `thumbnail: "pois_thumbs/<id>.jpg"`) |
| `rooms`, `search` | the bundle's rooms, and search documents including the added POIs |
| `manual` | the backend's manual layer (`add` lists each added POI's `label`, `xy`, `category`, `size_m`), for `scripts/pois.py --manual` |
| `updated` | ISO time of the last write |

The viewer reads `pois.json` after `nav_bundle.json` and applies it on top (POIs listed there
and missing from the bundle are added; the bundle's POIs stay as built). The browser's own
edits (localStorage) apply after that. `npm run assets:upload` uploads the file with the rest
of the scene, so the deployed site shows the POIs added locally; the deployed site cannot write
it (see the README).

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
