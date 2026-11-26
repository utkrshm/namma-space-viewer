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
  <id>/nav_bundle.json       navigation bundle: POIs, rooms, doorways, walkable grid (spacegen export)
  <id>/mesh_web.glb          collision mesh, floor frame (metres, z up); named by `mesh.url`
  <id>/thumbs/               POI pictures used by nav_bundle.json
  <id>/room_thumbs/          room pictures used by nav_bundle.json
```

The last four are the navigation bundle. Locally they are symlinks to the spacegen bundle
folder under `outputs/` (never copies); in production they are uploaded like the other files.
The bundle MUST come from the same run as the scene's splat (same SfM world). A scene file
set is complete when all eleven per-scene entries exist; the viewer still opens a scene without the
bundle (no rooms, no mesh collision, building outline only).

The builder links the bundle from `nav_bundle = "<spacegen bundle folder>"` in the scene's
entry of `tools/scenes*.toml` (`tools/build_scene.py`; `--link-nav` links it into an already
built scene).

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
| `nav` | `url` of `nav_bundle.json` |
| `mesh` | `url` of the collision mesh and its `frame` (text; the floor frame: metres, z up, floor at z = 0). `viewer_from_floor` in `nav_bundle.json` (`transforms`) maps it to viewer space. Free fly collides with it: all triangles in the camera's body band, and the mesh floor and ceiling limit the camera height. |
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
