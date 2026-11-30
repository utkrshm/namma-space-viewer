"""Navigation collider per scene: the scene's mesh combined with Aholo's voxel collider.

    uv run python -m tools.collider --config tools/scenes_r2.toml            # every scene
    uv run python -m tools.collider --config tools/scenes_r2.toml new-home-r2
    uv run python -m tools.collider ... --skip-voxel    # reuse the voxels of an earlier run

What it does, per scene:

1. Runs Aholo's splat-transform (`node_modules/.bin/splat-transform`, GPU through Vulkan, else
   CPU) on the scene's splat PLY with the `Voxel` task, after moving the splat into the floor frame
   (`transforms.world_to_floor` of the scene's nav_bundle.json): `voxel/voxel-meta.json`,
   `voxel/voxel.bin` (sparse voxel octree, 5 cm) and `voxel/collision.glb` (Aholo's own mesh).
2. Combines the voxels with the scene's mesh (the GLB named by the bundle's `mesh`, the one the
   viewer's collider and route grid used so far) into one triangle collider, `collider.glb`:
   - our mesh, except triangles lying wholly below 0.3 m (and reaching above 0.1 m, where the
     body starts) where the splat has nothing above the floor next to them: those are the floor
     itself, fitted a little high (the mesh's floor rises to 0.1-0.2 m in places, with steep
     edges, which shut Room E and a strip in Room F on New Home). They are moved onto the floor
     plane (z = 0), so they still count as floor and no longer as an obstacle;
   - plus Aholo voxels standing above the floor that are more than 0.15 m from every triangle of
     our mesh (where our mesh has a hole), from voxel clusters of at least 8 voxels (lone floaters
     dropped). Each such voxel adds its outside faces as triangles.
   Walls, glass and furniture of our mesh are never removed: the splat may have no density on
   glass, so its voxels are not trusted to open anything but the floor.
   A scene without a mesh gets the voxels alone (all voxels above the floor, same floater rule).
3. Writes `collider.json` (rule, parameters, counts, inputs) and top-down maps of the body band
   (0.1 m to 1.8 m above the floor) with the walkable cells for a 0.2 m body, and links
   `build/assets/<id>/collider.glb` to the output (docs/ASSETS.md).

Frames: everything is in the scene's floor frame (metres; x, y on the floor; z up; floor z = 0).
The viewer places collider.glb with the bundle's `transforms.viewer_from_floor`, like the mesh.
Output: <source_root>/outputs/spacegen/r2/colliders/<id>/.
"""

from __future__ import annotations

import argparse
import base64
import json
import subprocess
import time
import tomllib
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage

from tools.collider_io import Voxels, read_glb_triangles, read_voxels, write_glb_triangles

REPO = Path(__file__).resolve().parent.parent
OUT_ROOT = REPO / "build" / "assets"
# Aholo's CLI by its own path: PlayCanvas's splat-transform (tools/build_scene.py) has the same bin name.
SPLAT_TRANSFORM = REPO / "node_modules" / "@manycore" / "aholo-splat-transform" / "bin" / "cli.js"

VOXEL_SIZE_M = 0.05
OPACITY_CUTOFF = 0.1  # Aholo's default
FLOOR_LIKE_TOP_M = 0.3  # a triangle wholly below this may be the floor fitted high (any tilt)
ABOVE_FLOOR_M = 0.1  # the collider's body starts here (src/rooms/collision.ts); below is floor
HOLE_DISTANCE_M = 0.15  # Aholo voxels this far from our mesh fill a hole in it
MIN_CLUSTER_VOXELS = 8  # smaller voxel clusters (26-connected) are floaters
MAX_FILL_LOSS = 0.25  # drop the voxel fill if it closes more than this share of the walkable cells
BODY_BAND_M = (0.1, 1.8)  # floor + 0.1 m to eye (1.5 m) + 0.3 m: the route grid's band
BODY_RADIUS_M = 0.2  # src/body.ts


# --------------------------------------------------------------------------------------
# Inputs
# --------------------------------------------------------------------------------------


def floor_from_world(bundle: dict) -> np.ndarray:
    """4x4 row-major matrix: floor = (world - origin) @ R.T * metres_per_unit."""
    t = bundle["transforms"]["world_to_floor"]
    rotation = np.array(t["rotation"], dtype=np.float64)
    origin = np.array(t["origin"], dtype=np.float64)
    scale = float(t["metres_per_unit"])
    matrix = np.eye(4)
    matrix[:3, :3] = scale * rotation
    matrix[:3, 3] = -scale * rotation @ origin
    return matrix


def run_voxel(ply: Path, bundle: dict, out: Path, backend: str = "gpu") -> dict:
    """Aholo's Voxel task on the splat moved into the floor frame, into <out>/voxel/. Returns timing."""
    out.mkdir(parents=True, exist_ok=True)
    patch = out / "floor_from_world.patch.json"
    patch.write_text(json.dumps({"isRowMatrix": True, "transform": floor_from_world(bundle).reshape(-1).tolist()}))
    pipeline = {
        "version": 2,
        "base": "pipelineDir",
        "tasks": [
            {"id": "read", "type": "Read", "config": {"inputs": [str(ply)], "output": "splat", "maxShDegree": 0}},
            {"id": "floor", "type": "Modify", "config": {"input": "splat", "output": "floor", "modifyPaths": [patch.name]}},
            {
                "id": "voxel",
                "type": "Voxel",
                "config": {
                    "input": "floor",
                    "output": "voxel",
                    "voxelResolution": VOXEL_SIZE_M,
                    "opacityCutoff": OPACITY_CUTOFF,
                    "collisionMesh": "smooth",
                    "nodeEncoding": "raw",
                    "backend": backend,
                    "compression": "none",
                    "box": {"minCorner": [-80, -80, -2], "maxCorner": [80, 80, 5]},
                },
            },
        ],
    }
    (out / "pipeline.json").write_text(json.dumps(pipeline, indent=1))
    start = time.time()
    result = subprocess.run(["node", str(SPLAT_TRANSFORM), str(out / "pipeline.json")], capture_output=True, text=True, check=False)
    (out / "splat-transform.log").write_text(result.stdout + result.stderr)
    if result.returncode != 0:
        raise RuntimeError(f"splat-transform failed ({result.returncode}); see {out / 'splat-transform.log'}")
    backend = "gpu" if "Voxelizing (GPU)" in result.stdout else "cpu"
    return {"seconds": round(time.time() - start, 1), "backend": backend}


# --------------------------------------------------------------------------------------
# Geometry helpers
# --------------------------------------------------------------------------------------


def sample_triangles(triangles: np.ndarray, step: float) -> tuple[np.ndarray, np.ndarray]:
    """Points on every triangle at most `step` apart, and the triangle index of each point."""
    edges = np.stack(
        [
            np.linalg.norm(triangles[:, 1] - triangles[:, 0], axis=1),
            np.linalg.norm(triangles[:, 2] - triangles[:, 0], axis=1),
            np.linalg.norm(triangles[:, 2] - triangles[:, 1], axis=1),
        ],
        axis=1,
    )
    divisions = np.ceil(edges.max(1) / step).astype(int) + 1
    points, owners = [], []
    for n in np.unique(divisions):
        chosen = np.nonzero(divisions == n)[0]
        u, v = np.meshgrid(np.linspace(0, 1, n + 1), np.linspace(0, 1, n + 1))
        keep = u + v <= 1 + 1e-9
        u, v = u[keep], v[keep]
        t = triangles[chosen]
        p = t[:, None, 0] + u[None, :, None] * (t[:, None, 1] - t[:, None, 0]) + v[None, :, None] * (t[:, None, 2] - t[:, None, 0])
        points.append(p.reshape(-1, 3))
        owners.append(np.repeat(chosen, len(u)))
    if not points:
        return np.zeros((0, 3)), np.zeros(0, int)
    return np.concatenate(points), np.concatenate(owners)


def voxel_index(vox: Voxels, points: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Integer voxel indices of points and a mask of those inside the grid."""
    index = np.floor((points - vox.origin) / vox.size).astype(int)
    inside = np.all((index >= 0) & (index < np.array(vox.solid.shape)), axis=1)
    return index, inside


def surface_grid(vox: Voxels, triangles: np.ndarray) -> np.ndarray:
    """Voxels (same grid as `vox`) that a triangle passes through."""
    out = np.zeros(vox.solid.shape, dtype=bool)
    if len(triangles) == 0:
        return out
    points, _ = sample_triangles(triangles, vox.size / 3)
    index, inside = voxel_index(vox, points)
    i = index[inside]
    out[i[:, 0], i[:, 1], i[:, 2]] = True
    return out


def box_faces(mask: np.ndarray, vox: Voxels) -> np.ndarray:
    """Triangles of the outside faces of the voxels in `mask` (two per face)."""
    tris = []
    padded = np.pad(mask, 1)
    corners = np.array([[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]], dtype=np.float64)
    # Faces by outward direction: neighbour offset, corner ids (counter-clockwise seen from outside).
    faces = {
        (-1, 0, 0): (0, 4, 7, 3),
        (1, 0, 0): (1, 2, 6, 5),
        (0, -1, 0): (0, 1, 5, 4),
        (0, 1, 0): (3, 7, 6, 2),
        (0, 0, -1): (0, 3, 2, 1),
        (0, 0, 1): (4, 5, 6, 7),
    }
    sx, sy, sz = mask.shape
    for (dx, dy, dz), (a, b, c, d) in faces.items():
        neighbour = padded[1 + dx : 1 + dx + sx, 1 + dy : 1 + dy + sy, 1 + dz : 1 + dz + sz]
        ijk = np.argwhere(mask & ~neighbour).astype(np.float64)
        if len(ijk) == 0:
            continue
        base = vox.origin + ijk * vox.size
        quad = base[:, None, :] + corners[[a, b, c, d]][None] * vox.size
        tris.append(quad[:, [0, 1, 2]])
        tris.append(quad[:, [0, 2, 3]])
    return np.concatenate(tris) if tris else np.zeros((0, 3, 3))


def normals_z(triangles: np.ndarray) -> np.ndarray:
    n = np.cross(triangles[:, 1] - triangles[:, 0], triangles[:, 2] - triangles[:, 0])
    return np.abs(n[:, 2]) / np.maximum(np.linalg.norm(n, axis=1), 1e-12)


# --------------------------------------------------------------------------------------
# The rule
# --------------------------------------------------------------------------------------


def combine(mesh: np.ndarray | None, vox: Voxels, fill: bool = True) -> tuple[np.ndarray, dict]:
    """The combined collider (triangles, floor frame) and counts of what each step did."""
    z_centre = vox.centres(2)
    above = vox.solid & (z_centre - vox.size / 2 >= ABOVE_FLOOR_M - 1e-6)[None, None, :]

    # Floaters: clusters of fewer than MIN_CLUSTER_VOXELS above-floor voxels (26-connected).
    labels, count = ndimage.label(above, structure=np.ones((3, 3, 3), dtype=bool))
    sizes = np.bincount(labels.ravel(), minlength=count + 1)
    kept = above & (sizes[labels] >= MIN_CLUSTER_VOXELS)
    stats = {
        "voxels": int(vox.solid.sum()),
        "voxels_above_floor": int(above.sum()),
        "floater_voxels_dropped": int(above.sum() - kept.sum()),
    }

    if mesh is None or len(mesh) == 0:
        triangles = box_faces(kept, vox)
        stats.update({"mesh_triangles": 0, "voxels_added": int(kept.sum()), "triangles": len(triangles)})
        return triangles, stats

    # 1. Floor-like triangles of our mesh with no splat above the floor next to them.
    low_column = above & (z_centre <= FLOOR_LIKE_TOP_M + vox.size)[None, None, :]
    support2d = ndimage.binary_dilation(low_column.any(axis=2), structure=np.ones((3, 3), dtype=bool))
    floor_like = (mesh[:, :, 2].max(1) < FLOOR_LIKE_TOP_M) & (mesh[:, :, 2].max(1) >= ABOVE_FLOOR_M)
    candidates = np.nonzero(floor_like)[0]
    points, owner = sample_triangles(mesh[candidates], vox.size / 2)
    index, inside = voxel_index(vox, points)
    supported_point = np.zeros(len(points), dtype=bool)
    supported_point[inside] = support2d[index[inside, 0], index[inside, 1]]
    supported = np.zeros(len(candidates), dtype=bool)
    np.logical_or.at(supported, owner, supported_point)
    flatten = candidates[~supported]
    ours = mesh.copy()
    ours[flatten, :, 2] = 0.0

    # 2. Aholo voxels far from every triangle of our mesh: holes in it.
    near_ours = surface_grid(vox, mesh)
    reach = int(np.ceil(HOLE_DISTANCE_M / vox.size))
    ball = np.linalg.norm(np.indices((2 * reach + 1,) * 3) - reach, axis=0) <= reach
    near_ours = ndimage.binary_dilation(near_ours, structure=ball)
    fill = (kept & ~near_ours) if fill else np.zeros_like(kept)
    added = box_faces(fill, vox)

    stats.update(
        {
            "mesh_triangles": len(mesh),
            "floor_like_triangles": len(candidates),
            "floor_like_flattened": len(flatten),
            "voxels_added": int(fill.sum()),
            "voxel_triangles_added": len(added),
            "triangles": len(ours) + len(added),
        }
    )
    return np.concatenate([ours, added]), stats


# --------------------------------------------------------------------------------------
# Maps (top-down body band, the walkable cells for the body radius)
# --------------------------------------------------------------------------------------


def nav_grid(bundle: dict) -> dict:
    g = bundle["grid"]
    raw = np.frombuffer(base64.b64decode(g["clear_b64"]), np.uint8)
    clear = np.repeat(raw[0::2], raw[1::2]) if g.get("encoding") == "rle-base64" else raw
    return {"nx": g["nx"], "ny": g["ny"], "cell": g["cell"], "origin": g["origin_xy"], "walk": clear.reshape(g["ny"], g["nx"]) > 0}


def band_cells(grid: dict, triangles: np.ndarray) -> np.ndarray:
    """Grid cells under any part of a triangle inside the body band (top view)."""
    out = np.zeros((grid["ny"], grid["nx"]), dtype=bool)
    if len(triangles) == 0:
        return out
    z = triangles[:, :, 2]
    band = triangles[(z.max(1) >= BODY_BAND_M[0]) & (z.min(1) <= BODY_BAND_M[1])]
    points, _ = sample_triangles(band, grid["cell"] / 3)
    points = points[(points[:, 2] >= BODY_BAND_M[0]) & (points[:, 2] <= BODY_BAND_M[1])]
    ix = np.floor((points[:, 0] - grid["origin"][0]) / grid["cell"]).astype(int)
    iy = np.floor((points[:, 1] - grid["origin"][1]) / grid["cell"]).astype(int)
    ok = (ix >= 0) & (ix < grid["nx"]) & (iy >= 0) & (iy < grid["ny"])
    out[iy[ok], ix[ok]] = True
    return out


def walkable_for(grid: dict, blocked: np.ndarray, radius: float) -> np.ndarray:
    """Spacegen's walkable cells whose distance to a blocked cell is at least `radius` (as mesh-grid.ts)."""
    distance = ndimage.distance_transform_edt(~blocked) * grid["cell"] - 0.2 * grid["cell"]
    return grid["walk"] & (distance >= radius)


def draw_map(grid: dict, blocked: np.ndarray, walkable: np.ndarray, title: str, marks: list[tuple[str, list[float]]], rooms: list[dict]) -> Image.Image:
    ny, nx = blocked.shape
    rgb = np.full((ny, nx, 3), 12, np.uint8)
    rgb[grid["walk"]] = (45, 45, 52)
    rgb[walkable] = (40, 120, 70)
    rgb[blocked] = (235, 235, 235)
    scale = 3
    image = Image.fromarray(rgb[::-1]).resize((nx * scale, ny * scale), Image.NEAREST)
    draw = ImageDraw.Draw(image)

    def px(x: float, y: float) -> tuple[float, float]:
        return ((x - grid["origin"][0]) / grid["cell"] * scale, (ny - (y - grid["origin"][1]) / grid["cell"]) * scale)

    for room in rooms:
        if room.get("polygon_m"):
            poly = [px(*p) for p in room["polygon_m"]]
            draw.line(poly + [poly[0]], fill=(230, 180, 40), width=1)
            draw.text(px(*room["centre_m"]), room.get("label") or room["id"], fill=(255, 210, 60))
    for label, (x, y) in marks:
        cx, cy = px(x, y)
        draw.ellipse([cx - 7, cy - 7, cx + 7, cy + 7], outline=(255, 60, 220), width=2)
        draw.text((cx + 9, cy - 6), label, fill=(255, 120, 230))
    draw.rectangle([0, 0, image.width, 22], fill=(0, 0, 0))
    draw.text((6, 5), f"{title}   white: obstacle in the body band   green: walkable for a {BODY_RADIUS_M} m body   grey: grid only", fill=(240, 240, 240))
    return image


# --------------------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------------------


def build(scene: dict, root: Path, skip_voxel: bool) -> dict:
    sid = scene["id"]
    assets = OUT_ROOT / sid
    bundle = json.loads((assets / "nav_bundle.json").read_text())
    # `collider_dir` in the scenes file keeps colliders of other splat/mesh versions apart.
    out = root / "outputs" / "spacegen" / "r2" / "colliders" / scene.get("collider_dir", sid)
    out.mkdir(parents=True, exist_ok=True)
    ply = root / scene["ply"]

    voxel_run = {"skipped": True}
    if not skip_voxel or not (out / "voxel" / "voxel-meta.json").exists():
        voxel_run = run_voxel(ply, bundle, out, scene.get("voxel_backend", "gpu"))
    vox = read_voxels(out / "voxel" / "voxel-meta.json")

    mesh_url = (bundle.get("mesh") or {}).get("url")
    mesh = read_glb_triangles(assets / mesh_url) if mesh_url else None
    triangles, stats = combine(mesh, vox)

    # Maps: ours, Aholo's collision mesh, Aholo's voxels and the combined collider.
    grid = nav_grid(bundle)
    # A splat with many floaters (no plane prior) fills the walkway with voxel blobs; then the
    # hole filling does more harm than good. Drop it when it takes away more than MAX_FILL_LOSS of
    # the cells our mesh leaves walkable for the body (the floor fix is kept).
    if mesh is not None and len(mesh):
        ours_walk = walkable_for(grid, band_cells(grid, mesh), BODY_RADIUS_M).sum()
        combined_walk = walkable_for(grid, band_cells(grid, triangles), BODY_RADIUS_M).sum()
        stats["fill_walkable_loss"] = round(float(1 - combined_walk / max(ours_walk, 1)), 3)
        if combined_walk < (1 - MAX_FILL_LOSS) * ours_walk:
            triangles, stats2 = combine(mesh, vox, fill=False)
            stats2["fill_walkable_loss"] = stats["fill_walkable_loss"]
            stats2["fill_dropped"] = f"the voxel fill removed {stats['fill_walkable_loss']:.0%} of the mesh's walkable cells (limit {MAX_FILL_LOSS:.0%})"
            stats = stats2
    write_glb_triangles(out / "collider.glb", triangles, {"frame": "floor frame, metres, z up", "rule": "tools/collider.py"})
    aholo_mesh = read_glb_triangles(out / "voxel" / "collision.glb") if (out / "voxel" / "collision.glb").exists() else np.zeros((0, 3, 3))
    above = vox.solid & (vox.centres(2) - vox.size / 2 >= ABOVE_FLOOR_M - 1e-6)[None, None, :]
    marks = [(m["label"], m["xy_m"]) for m in scene.get("collider_marks", [])]
    maps = {}
    layers = {"ours": mesh if mesh is not None else np.zeros((0, 3, 3)), "aholo-collision-glb": aholo_mesh, "aholo-voxels": box_faces(above, vox), "combined": triangles}
    (out / "maps").mkdir(exist_ok=True)
    tiles = []
    for name, tris in layers.items():
        blocked = band_cells(grid, tris)
        walkable = walkable_for(grid, blocked, BODY_RADIUS_M)
        maps[name] = {"blocked_cells": int(blocked.sum()), "walkable_cells_0.2m": int(walkable.sum()), "walkable_cells_0.1m": int(walkable_for(grid, blocked, 0.1).sum())}
        tile = draw_map(grid, blocked, walkable, f"{sid}: {name}", marks, bundle.get("rooms", []))
        tile.save(out / "maps" / f"{name}.png")
        tiles.append(tile)
    sheet = Image.new("RGB", (tiles[0].width * 2 + 8, tiles[0].height * 2 + 8), (0, 0, 0))
    for i, tile in enumerate(tiles):
        sheet.paste(tile, ((i % 2) * (tile.width + 8), (i // 2) * (tile.height + 8)))
    sheet.save(out / "maps" / "sheet.png")

    record = {
        "scene": sid,
        "frame": "floor frame: metres, x and y on the floor, z up, floor z = 0 (nav_bundle.json transforms.world_to_floor)",
        "inputs": {"splat_ply": str(ply), "mesh": str((assets / mesh_url).resolve()) if mesh_url else None, "nav_bundle": str((assets / "nav_bundle.json").resolve())},
        "aholo_voxel": {"tool": "@manycore/aholo-splat-transform Voxel", "voxel_size_m": vox.size, "opacity_cutoff": OPACITY_CUTOFF, **voxel_run},
        "rule": {
            "floor_like": f"our triangles with top in [{ABOVE_FLOOR_M}, {FLOOR_LIKE_TOP_M}) m and no splat voxel above {ABOVE_FLOOR_M} m within one voxel: moved to z = 0",
            "holes": f"Aholo voxels above {ABOVE_FLOOR_M} m, more than {HOLE_DISTANCE_M} m from our mesh, in clusters of at least {MIN_CLUSTER_VOXELS}: outside faces added",
            "no_mesh": "all Aholo voxels above the floor (same floater rule)",
        },
        "counts": stats,
        "maps": maps,
    }
    (out / "collider.json").write_text(json.dumps(record, indent=1))

    link = assets / "collider.glb"
    if link.is_symlink() or link.exists():
        link.unlink()
    link.symlink_to(out / "collider.glb")  # a link into outputs/, like the scene's other inputs
    return record


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("scenes", nargs="*")
    parser.add_argument("--config", type=Path, default=REPO / "tools" / "scenes_r2.toml")
    parser.add_argument("--skip-voxel", action="store_true", help="reuse voxel/ from an earlier run")
    args = parser.parse_args()

    config = tomllib.loads(args.config.read_text())
    root = (args.config.parent / config["source_root"]).resolve()
    for scene in config["scene"]:
        if args.scenes and scene["id"] not in args.scenes:
            continue
        record = build(scene, root, args.skip_voxel)
        print(json.dumps({"scene": record["scene"], "counts": record["counts"], "maps": record["maps"]}, indent=1))


if __name__ == "__main__":
    main()
