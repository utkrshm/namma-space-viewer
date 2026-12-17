# Scene assets: contract between the builder and the viewer

`tools/build_scene.py` writes these files and `src/` reads them. Locally they live in
`build/assets/` and are served by Vite at `/assets/*`.

The three scenes (`house`, `room`, `corridor`) are tracked in git under `build/assets/` as real
files (not links), so a checkout serves the page as is. `capture.mp4` is left out: the page does
not load it. The builders still write links into `build/assets/<id>/`; after a rebuild, replace
them with the files (`cp -rL`) before committing. `corridor` has an empty `pois.json` on purpose
(`detect_pois = false` in tools/scenes_r2.toml). The source folders under outputs/ keep the
scenes' earlier ids (`new-home-r2`, `vyas-room-r2`). In production they live in the R2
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
  <id>/nav_bundle.json       walkable grid, frames, rooms (outlines, pictures), doorways, mesh
  <id>/thumbs/, room_thumbs/ pictures of the POIs and rooms (crops of capture frames)
  <id>/pois.json             REQUIRED: the scene's POIs (link to a copy under outputs/, below)
  <id>/pois_thumbs/<id>.jpg  pictures of POIs added in the viewer (link, next to pois.json's copy)
  <id>/collider.glb          navigation collider: our mesh combined with Aholo's voxels (link, below)
```

## Scene mesh and bundle in the build

A scene in the scenes file may also name `mesh` (a floor-frame triangle PLY, e.g. spacegen's TSDF
mesh): `build_scene.py` writes its web copy `mesh_web.glb` (POSITION, NORMAL, COLOR_0, about 200k
faces by vertex clustering, `tools/mesh_web.py`) and `meta.mesh`. `nav_bundle` links that bundle
(with `thumbs/`, `room_thumbs/`) and checks its `viewer_from_world` against the build's; with
`viewer_frame = "nav_bundle"` the build keeps the bundle's viewer frame instead of fitting the
plan's yaw to the splat again (needed when only the splat changes). `--assets DIR` builds into
another folder (e.g. under outputs/), whose files are then linked into `build/assets/<id>/`.

## Scenes from a live run (`corridor`)

`tools/run_scene.py` builds a scene from a 3DRef run folder that is still running (orchestrate.py
stages in its `state.json`; the folder is only read) and keeps it current:

```sh
uv run --with av python -m tools.run_scene build corridor    # everything, once
uv run --with av python -m tools.run_scene pois corridor     # pois.json only
nohup nice -n 19 uv run --with av python -m tools.run_scene watch corridor --every 300 > <site_dir>/watch.log 2>&1 &
```

Scene keys (tools/scenes_r2.toml): `run_folder`, `site_dir` (outputs; `build/<id>/` there is
linked into build/assets/<id>/). Generated, not measured: the floor frame (RANSAC floor plane of
the run's TSDF mesh; metres per unit from a 1.5 m camera height, `scene_frame.json` records the
checks), the walkable grid (from the mesh) and one room "Corridor" (no rooms or doorways), and
the POIs: the poi stage's per-frame VLM boxes lifted to 3D with the frame camera and the fused
depth or a TSDF ray, merged across frames, kept when seen in at least 2 frames (`stats` in
pois.json counts each step; every POI carries `review_required`). Places added with + (kind
"manual") are kept on refresh. While the run uses the GPU, everything runs on CPU and scene.sog
has SH 0 (no view-dependent colour); after the run completes, the next refresh writes the full
SOG on the GPU. The page reads pois.json on load (served without caching), so a reload shows new
POIs; files are replaced atomically.

## `collider.glb` (navigation collider)

Built per scene by `tools/collider.py` (`uv run python -m tools.collider --config
tools/scenes_r2.toml [<id> ...]`) into `outputs/spacegen/r2/colliders/<id>/` of the source
checkout and linked into the scene folder. One mesh of triangles (positions only) in the floor
frame (metres, z up, floor z = 0), placed with the bundle's `transforms.viewer_from_floor` like
`mesh_web.glb`. When it is present the viewer uses it for the free-fly collision and the route
grid (`src/rooms/layer.ts`); without it, or with `?collider=mesh` in the page URL, it uses the
bundle's mesh as before. The "Mesh" view and the sight lines of Walk to still use `mesh_web.glb`.

How it is made: Aholo's `splat-transform` (npm `@manycore/aholo-splat-transform`, a dev
dependency) runs its `Voxel` task on the scene's splat PLY moved into the floor frame (5 cm voxels,
opacity cutoff 0.1, GPU through Vulkan, else CPU): `voxel/voxel-meta.json`, `voxel/voxel.bin`,
`voxel/collision.glb`. Then our mesh is kept, except triangles lying wholly below 0.3 m with no
splat voxel above 0.1 m next to them (the floor fitted a little high: moved to z = 0), and the
outside faces of Aholo voxels more than 0.15 m from our mesh are added (holes in our mesh; voxel
clusters under 8 voxels are dropped as floaters). Walls, glass and furniture of our mesh are never
removed. A scene without a mesh gets the voxels alone. `collider.json` records the rule, the
counts and the inputs; `maps/` has top-down maps of the body band (ours, Aholo's collision.glb,
Aholo's voxels, combined) with the cells walkable for a 0.2 m body. Check: `node --test
tests/collider.test.mjs`.

## `pois.json` (required)

Every scene must have `pois.json`. It is the viewer's only source of POIs.
`tools/build_scene.py` stops with an error when the scenes file names no `pois` for a scene or
the file is missing or unreadable, and `--check` exits 1 for a built scene without it:

```sh
uv run python -m tools.build_scene --config tools/scenes_r2.toml --check       # every scene
uv run python -m tools.build_scene --config tools/scenes_r2.toml --link-pois   # (re)link only
```

**Where it lives.** The scenes file names it per scene (`pois = "..."`, relative to
`source_root`). For the Round 2 scenes it is a copy of the run's spacegen POI file, kept under
the source checkout's outputs so the pipeline output is never written:

| Scene | `pois.json` (linked into `build/assets/<id>/`) | Copied from |
|---|---|---|
| house | `outputs/spacegen/r2/scene_pois/new-home-r2/pois.json` | `outputs/spacegen/r2/wp6/new_home_r2/pois/pois.json` (48 POIs; the source of the scene's `nav_bundle.json`) |
| room | `outputs/spacegen/r2/scene_pois/vyas-room-r2/pois.json` | `outputs/spacegen/r2/wp6/vyas_room_r2/pois/pois.json` (29 POIs) |

The build links it into the scene folder (`<id>/pois.json` → the copy), the same rule as the
other large or shared inputs.

**Format** (spacegen `scripts/pois.py` output; extra keys are kept and ignored):

| Key | Required | Content |
|---|---|---|
| `version` | yes | 1 |
| `pois` | yes | list of POI records, below |
| `rooms` | no | the pipeline's own rooms; not used by the viewer (rooms come from `nav_bundle.json`) |
| `search` | no | `{docs: [...]}`; the viewer rebuilds it, the + key appends to it |
| `manual` | no | the backend's manual layer: `rename`, `delete`, `add`, `rooms` lists (the + key adds an `add` entry per place); the pipeline's own `{unmatched}` may sit beside them |
| `frame`, `start_xy_m`, `stats`, `provenance`, `scene`, `exported_by`, `updated` | no | as written by the pipeline or the viewer |

A POI record: `id` (string, unique), `label` (string) and `centre_m` ([x, y, z] floor metres)
are required. Used when present: `category`, `aliases`, `hints`, `kind` (`"object"` from the
pipeline, `"manual"` for places added by hand), `confidence`, `room`, `box` (`centre_m`,
`size_m`, `yaw_rad`, `footprint_m`), `standing_point` (`xy_m`, `distance_m`), `view`,
`thumbnail` (path relative to the scene folder), `route_from_start`. Frame: the floor frame
(x, y metres on the floor, y up on the map, z up, floor z = 0) of the scene's run, the same as
`nav_bundle.json`.

**How the viewer uses it** (`src/poi/scene-pois.ts`). The file's `pois` replace the bundle's
`pois`. The bundle still gives the walkable grid, the frames, the room outlines and pictures,
the doorways and the mesh. Each POI's `room` is put in terms of the bundle's rooms (Room A,
...): its own `room` when that is a bundle room, else the room the bundle's export gave the POI
with the same id, else the outline that holds its centre. The search documents are rebuilt from
the POIs and rooms. So the bundle's `pois` and `search` keys are not used except for that room
lookup. A scene without a readable `pois.json` still opens with the bundle's POIs and says so
(old builds only).

**Writing.** The + key writes to it through `server/pois-api.ts` (the `/api/pois` endpoint of
the Vite dev and preview servers). Each added place is appended to `pois` (`kind: "manual"`,
`thumbnail: "pois_thumbs/<id>.jpg"`), to `search.docs`, and to `manual.add` (`label`, `xy`,
`category`, `aliases`, `size_m`), and `updated` is set. When `pois.json` is a link, the API
writes at the link's resolved target only if that lies inside the source checkout's `outputs/`
(`/home/utkarsh/namma-space-iitb-vyas/outputs/`); any other link is refused. The picture goes to
`pois_thumbs/` next to the real file, linked into the scene folder. Writes are atomic (temporary
file and rename). `npm run assets:upload` uploads the file with the scene; the deployed site
cannot write it (see the README).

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
| `start` | optional: the start view the pipeline chose (tiered scenes: on the lowest floor, at least 1 m from its edge, facing the higher floor; the submission pipeline: the first capture camera with 0.3 m clearance on the walk grid, facing along the path): viewer-space eye `position`, level `look` direction, `eye_height_m`, `rule` (tiered scenes also `floor_xy_m`, `floor_z_m`). When present the viewer starts there instead of at `start_t`'s camera. |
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
| Radius | 0.15 | the body is a capsule of this radius around its axis |
| Lower end | 0.10 above the floor | the axis starts here; the radius reaches down to the floor |
| Upper end | 0.30 above the camera | the axis ends here; the head is the radius above it |
| Floor | triangles wholly below the lower end | treated as floor (the height limits handle it), not as obstacles |
| Camera height | 0.30 to 2.40 above the floor | the lowest and highest camera height |
| Floor margin | 0.50 | the camera stays this far above the mesh's up-facing surface under it |
| Ceiling margin | 0.15 | the camera stays this far below the mesh's down-facing surface over it |

On tiered scenes (seating, split levels) and scenes whose capture drifted in height (SJT) the bundle's grid carries local floor heights
(`nav_bundle.json` `grid.floor`: int16 centimetres of floor-frame z per grid cell, row-major like
`clear_b64`, little-endian base64, smoothed by `smoothing_m`; `src/floor-height.ts`). "Above the
floor" in the table then means above the floor under that place, the lower end sits 0.35 m above it
(stair and tier risers are stepped over, seats are not), and free fly keeps the camera's height above
that floor while walking, so it climbs and descends the tiers diagonally. Guided walks and plan
jumps also use that floor. Scenes without `grid.floor` keep one floor plane.

Routes on such scenes are planned on levels (`src/nav/levels.ts`, `src/nav/clear-planner.ts`).
The smoothed floor hides cliffs, so the viewer measures the true floor of every grid cell from
the collider mesh (the highest up-facing triangle within 1 m below and 0.5 m above the smoothed
floor). Cells the grid leaves out within 0.6 m of its walkable cells join it where the mesh shows
floor and the body keeps its clearance (on Auditorium: the top of the stage stairs). Between
neighbouring cells whose true floors differ by more than 0.4 m (a stage edge, a tier wall) the
higher cell is blocked, so routes take stairs and ramps instead. The body's band for the route
clearance is measured from the local floor and starts at the collider's step height (0.35 m).
When no route keeps to that, the planner falls back to the grid as built, and a route that then
crosses a drop is flagged in the "Walk to" card.

The collider and the sight-line mesh are read into typed arrays sized up front: a plain JS array
stops at 2^27 numbers in V8 (about 15M triangles), which SJT's 16.1M-triangle collider passed, so
it never loaded. The submission pipeline now also keeps `collider.glb` at or under 2M triangles.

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
