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
| `mesh` | `url` (GLB, `mesh_web.glb`) and `frame`: the collision mesh, in the floor frame (metres, z up, floor z = 0). The viewer places it with the bundle's `transforms.viewer_from_floor`. Present when the bundle has a mesh. |
| `scene_frame_source` | where up/floor came from |

## Collision mesh

The viewer's free fly does not pass through the scene's mesh (`meta.mesh`, loaded by `src/rooms/mesh.ts`).
The camera is a vertical body in viewer space:

| Part | Value (metres) | Meaning |
|---|---|---|
| Radius | 0.10 | the body is a capsule of this radius around its axis |
| Lower end | 0.10 above the floor | the axis starts here; the radius reaches down to the floor |
| Upper end | 0.30 above the camera | the axis ends here; the head is the radius above it |
| Floor | triangles wholly below the lower end | treated as floor (the height limits handle it), not as obstacles |
| Camera height | 0.30 to 2.40 above the floor | the lowest and highest camera height |
| Floor margin | 0.50 | the camera stays this far above the mesh's up-facing surface under it |
| Ceiling margin | 0.15 | the camera stays this far below the mesh's down-facing surface over it |

Sideways contacts push the body out, so a table, a chair or a wall stops it at its surface at any
height from the floor to the head. Heights are only clamped (floor and ceiling limits), never pushed.
The values are metres; the collider converts them with the viewer's scale (`viewerUnitsPerMetre`).
The body is only as closed as the mesh: where the mesh has a gap (a hole at a table edge, a missing
wall patch), the body can pass through it.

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
