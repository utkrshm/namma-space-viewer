"""A Gausswalk scene from a live 3DRef run folder (orchestrate.py stages), kept up to date.

    uv run --with av python -m tools.run_scene build corridor      # once: everything
    uv run --with av python -m tools.run_scene pois corridor       # POIs only (from the answers)
    uv run --with av python -m tools.run_scene watch corridor --every 300   # refresh forever

The scene's entry in tools/scenes_r2.toml names the run folder (`run_folder`) and the output
folder (`site_dir`); the stage outputs are found in the run's state.json, so new or re-run stages
are picked up. The run folder is only read.

What `build` does (CPU only; the run's GPU pipeline is not touched):

1. Floor frame (the run has none): up is the mean camera up (−y in OpenCV axes); the floor is
   the plane fitted (RANSAC) to the mesh's up-facing vertices in the densest height band below
   the cameras, and up is refined to that plane's normal. The camera height is the median height
   of the cameras over that plane. Metres per unit = 1.5 m / camera height (the run's own
   assumption, that the phone was carried at 1.5 m; the run used 1.573). Written to
   `<site_dir>/scene_frame.json` with the checks (floor residual, wall tilt).
2. The normal scene build (tools/build_scene.py) into `<site_dir>/build/<id>/`: scene.sog (SOG on
   CPU), capture.mp4 from the frames, poses, minimap, walkable, poster, meta.json, and
   mesh_web.glb from the run's TSDF mesh moved into the floor frame.
3. A minimal nav bundle (`nav_bundle.json`; the run has no spacegen navmap or rooms): the walkable
   grid from the mesh (floor seen within 0.15 m of z = 0, no mesh in the body band 0.1-1.8 m
   within 0.1 m, the camera path always free, the part connected to the camera path), one room
   "Corridor" outlining it, no doorways; transforms; the camera path.
4. POIs (`pois/pois.json` + `pois/thumbs/`), see `build_pois`.
5. The links in build/assets/<id>/ and the navigation collider (tools/collider.py, Aholo voxels
   on CPU).

POIs: the run's poi stage asks a VLM for boxes on every frame (answers/<frame>.json; its own
pois.json comes only at the end and has no 3D either). Each box is lifted to 3D with that frame's
camera (cameras.json) and the run's fused depth (fusion priors, SfM camera-axis z; median over the
middle of the box), then the same category within a radius is merged across frames (median
position; text, evidence and confidence kept; the crop of the best detection as the picture).
Boxes without valid depth are counted, not placed.

Frames: SfM world (the run) → floor frame (metres, z up, floor z = 0) by scene_frame.json and
metres_per_unit; the viewer frame comes from build_scene.py (meta.viewer_from_world).
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import math
import os
import re
import sys
import time
import tomllib
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage

from tools import build_scene, collider
from tools.mesh_web import read_ply_mesh

REPO = Path(__file__).resolve().parent.parent
CONFIG = REPO / "tools" / "scenes_r2.toml"
EYE_M = 1.5
CELL_M = 0.05
CONFIDENCE = {"high": 0.9, "medium": 0.6, "low": 0.3}
MERGE_RADIUS_M = {"room": 1.0, "elevator": 1.0, "stairs": 1.5, "exit": 1.0}  # others: 0.5 m
MIN_FRAMES = 2  # a POI must be detected in at least this many frames
CATEGORIES = {"elevator", "room", "room number", "exit", "stairs", "fire extinguisher", "water cooler", "bin"}
ALIASES = {"dustbin": "bin", "trash bin": "bin", "fire exit": "exit", "extinguisher": "fire extinguisher", "room sign": "room number"}
LABELS = {"room": "room door", "room number": "room sign", "exit": "exit", "stairs": "stairs", "elevator": "elevator", "fire extinguisher": "fire extinguisher", "water cooler": "water cooler", "bin": "bin"}


def log(message: str) -> None:
    print(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {message}", flush=True)


def write_atomic(path: Path, text: str) -> None:
    """Write via a temporary file and rename, so readers never see half a file."""
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    tmp.write_text(text)
    os.replace(tmp, path)


# --------------------------------------------------------------------------------------
# The run
# --------------------------------------------------------------------------------------


class Run:
    """Stage outputs of the run folder, from its state.json (read only)."""

    def __init__(self, folder: Path):
        self.folder = folder
        self.state = json.loads((folder / "state.json").read_text())
        done = self.state.get("completed", {})
        self.splat = Path(done["splat"]["output"]) / "splat" if "splat" in done else None
        self.mesh = Path(done["mesh"]["output"]) if "mesh" in done else None
        self.fusion = Path(done["fusion"]["output"]) if "fusion" in done else None
        if "poi_3dref" in done:
            self.poi = Path(done["poi_3dref"]["output"])
        else:  # still running: the newest poi_3dref_* folder
            candidates = sorted(folder.glob("poi_3dref_*"), key=lambda p: p.stat().st_mtime)
            self.poi = candidates[-1] if candidates else None
        self.complete = self.state.get("status") in ("complete", "complete_with_delivery_issues")
        self.splat_files = json.dumps(done.get("splat", {}).get("files", {}), sort_keys=True)
        self.source_run = Path(json.loads((self.mesh / "report.json").read_text())["run"]) if self.mesh else None

    def fingerprint(self, part: str) -> str:
        """What a refresh depends on: stage files (assets) or the detections (pois)."""
        h = hashlib.sha256()
        if part == "assets":
            h.update(str(self.complete).encode())
            for name in ("splat", "mesh", "fusion"):
                h.update(json.dumps(self.state.get("completed", {}).get(name, {}).get("files", {}), sort_keys=True).encode())
        else:
            if self.poi:
                final = self.poi / "pois.json"
                h.update(str(final.stat().st_mtime_ns if final.exists() else 0).encode())
                answers = sorted((self.poi / "answers").glob("*.json"))
                h.update(f"{len(answers)}:{answers[-1].stat().st_mtime_ns if answers else 0}".encode())
        return h.hexdigest()


def scene_entry(scene_id: str) -> tuple[dict, Path]:
    config = tomllib.loads(CONFIG.read_text())
    root = (CONFIG.parent / config["source_root"]).resolve()
    for scene in config["scene"]:
        if scene["id"] == scene_id:
            return scene, root
    raise SystemExit(f"no scene {scene_id} in {CONFIG}")


def cameras_of(run: Run) -> dict:
    cams = json.loads((run.splat / "cameras.json").read_text())["cameras"]
    out = {}
    for cam in cams:
        w2c = np.array(cam["world_to_camera"], dtype=np.float64)
        out[cam["name"]] = {"w2c": w2c, "centre": -w2c[:3, :3].T @ w2c[:3, 3], "K": np.array(cam["intrinsics"], dtype=np.float64), "width": cam["width"], "height": cam["height"]}
    return out


# --------------------------------------------------------------------------------------
# 1. Floor frame
# --------------------------------------------------------------------------------------


def estimate_floor_frame(run: Run, cams: dict, seed: int = 0) -> dict:
    vertices, faces, normals, _ = read_ply_mesh(run.mesh / "mesh.ply")
    centres = np.array([c["centre"] for c in cams.values()])
    up = -np.mean([c["w2c"][1, :3] for c in cams.values()], axis=0)
    up /= np.linalg.norm(up)
    mean = centres.mean(axis=0)

    # Floor candidates: vertices facing up (either winding) below the lowest camera.
    heights = (vertices - mean) @ up
    facing = np.abs(normals @ up) > 0.9 if normals is not None else np.ones(len(vertices), bool)
    below = facing & (heights < ((centres - mean) @ up).min() - 0.1)
    hist, edges = np.histogram(heights[below], bins=200)
    peak = 0.5 * (edges[np.argmax(hist)] + edges[np.argmax(hist) + 1])
    band = below & (np.abs(heights - peak) < 0.15)
    points = vertices[band]

    # RANSAC plane, then least squares on the inliers.
    rng = np.random.default_rng(seed)
    best, best_count = None, -1
    tolerance = 0.02
    for _ in range(400):
        a, b, c = points[rng.choice(len(points), 3, replace=False)]
        n = np.cross(b - a, c - a)
        if np.linalg.norm(n) < 1e-9:
            continue
        n /= np.linalg.norm(n)
        if abs(n @ up) < 0.95:
            continue
        count = int((np.abs((points - a) @ n) < tolerance).sum())
        if count > best_count:
            best, best_count = (a, n), count
    a, n = best
    inliers = points[np.abs((points - a) @ n) < tolerance]
    centroid = inliers.mean(axis=0)
    _, _, vt = np.linalg.svd(inliers - centroid)
    normal = vt[2] if vt[2] @ up > 0 else -vt[2]
    residual = float(np.sqrt(np.mean(((inliers - centroid) @ normal) ** 2)))

    camera_heights = (centres - centroid) @ normal
    camera_height = float(np.median(camera_heights))
    origin = centroid + ((mean - centroid) - ((mean - centroid) @ normal) * normal)  # the mean camera's foot
    rotation = build_scene.basis_with_up(normal)
    unit = EYE_M / camera_height

    # Checks: walls (mesh faces whose normal is within 30 deg of horizontal) and their tilt.
    tris = vertices[faces]
    fn = np.cross(tris[:, 1] - tris[:, 0], tris[:, 2] - tris[:, 0])
    area = np.linalg.norm(fn, axis=1) / 2
    fn = fn / np.maximum(np.linalg.norm(fn, axis=1, keepdims=True), 1e-12)
    vertical = np.abs(fn @ normal) < 0.5
    tilt = np.degrees(np.arcsin(np.clip(np.abs(fn[vertical] @ normal), 0, 1)))
    return {
        "version": 1,
        "rotation": rotation.tolist(),
        "origin": origin.tolist(),
        "camera_height": camera_height,
        "metres_per_unit": unit,
        "source": "estimated by tools/run_scene.py: RANSAC floor plane of the run's TSDF mesh below the cameras, up = its normal",
        "checks": {
            "floor_inliers": len(inliers),
            "floor_rms_residual_units": residual,
            "floor_rms_residual_m": residual * unit,
            "up_vs_camera_up_deg": float(np.degrees(np.arccos(np.clip(normal @ up, -1, 1)))),
            "camera_height_units_median": camera_height,
            "camera_height_m_p05_p95": [float(np.percentile(camera_heights, 5) * unit), float(np.percentile(camera_heights, 95) * unit)],
            "wall_area_share": float(area[vertical].sum() / area.sum()),
            "wall_tilt_deg_median_p90": [float(np.median(tilt)), float(np.percentile(tilt, 90))],
            "run_assumed_metres_per_unit": 1.573,
        },
    }


# --------------------------------------------------------------------------------------
# 3. Nav bundle
# --------------------------------------------------------------------------------------


def floor_matrix(floor: dict) -> np.ndarray:
    """4x4 SfM world → floor frame (metres)."""
    r = np.array(floor["rotation"])
    o = np.array(floor["origin"])
    s = float(floor["metres_per_unit"])
    m = np.eye(4)
    m[:3, :3] = s * r
    m[:3, 3] = -s * r @ o
    return m


def rle(values: np.ndarray) -> str:
    out = bytearray()
    flat = values.ravel()
    i = 0
    while i < len(flat):
        v = int(flat[i])
        n = 1
        while i + n < len(flat) and n < 255 and flat[i + n] == v:
            n += 1
        out += bytes((v, n))
        i += n
    return base64.b64encode(bytes(out)).decode()


def outline(mask: np.ndarray) -> list[tuple[int, int]]:
    """Boundary of the largest blob of `mask` (Moore-neighbour tracing), as (x, y) cell corners."""
    labels, count = ndimage.label(mask)
    if count == 0:
        return []
    biggest = 1 + int(np.argmax(np.bincount(labels.ravel())[1:]))
    blob = np.pad(labels == biggest, 1)
    ys, xs = np.nonzero(blob)
    start = (int(xs[np.argmin(ys * blob.shape[1] + xs)]), int(ys.min()))
    dirs = [(1, 0), (1, 1), (0, 1), (-1, 1), (-1, 0), (-1, -1), (0, -1), (1, -1)]
    path, current, back = [start], start, 6
    for _ in range(blob.size):
        for k in range(8):
            d = (back + 1 + k) % 8
            nxt = (current[0] + dirs[d][0], current[1] + dirs[d][1])
            if blob[nxt[1], nxt[0]]:
                back = (d + 4) % 8
                current = nxt
                break
        if current == start:
            break
        path.append(current)
    return [(x - 1, y - 1) for x, y in path]


def simplify(points: list[tuple[float, float]], tolerance: float) -> list[tuple[float, float]]:
    """Douglas-Peucker on a closed outline."""
    if len(points) < 4:
        return points

    def dp(pts):
        a, b = np.array(pts[0]), np.array(pts[-1])
        ab = b - a
        length = np.hypot(*ab)
        best, index = 0.0, 0
        for i in range(1, len(pts) - 1):
            p = np.array(pts[i])
            d = abs(ab[0] * (p - a)[1] - ab[1] * (p - a)[0]) / length if length > 0 else np.hypot(*(p - a))
            if d > best:
                best, index = d, i
        if best <= tolerance:
            return [pts[0], pts[-1]]
        return dp(pts[: index + 1])[:-1] + dp(pts[index:])

    half = len(points) // 2
    return dp(points[: half + 1])[:-1] + dp(points[half:] + [points[0]])[:-1]


def nav_bundle(scene_id: str, run: Run, cams: dict, floor: dict, meta: dict, mesh_url: str) -> dict:
    m = floor_matrix(floor)
    vertices, faces, _, _ = read_ply_mesh(run.mesh / "mesh.ply")
    v = vertices @ m[:3, :3].T + m[:3, 3]
    tris = v[faces]
    centres = np.array([c["centre"] for c in cams.values()]) @ m[:3, :3].T + m[:3, 3]
    order = sorted(cams)  # camera names follow capture order
    path = np.array([(cams[n]["centre"] @ m[:3, :3].T + m[:3, 3])[:2] for n in order])

    low = np.minimum(tris.reshape(-1, 3).min(0)[:2], centres[:, :2].min(0)) - 0.5
    high = np.maximum(tris.reshape(-1, 3).max(0)[:2], centres[:, :2].max(0)) + 0.5
    nx, ny = math.ceil((high[0] - low[0]) / CELL_M), math.ceil((high[1] - low[1]) / CELL_M)

    points, _ = collider.sample_triangles(tris, CELL_M / 3)
    ix = np.floor((points[:, 0] - low[0]) / CELL_M).astype(int)
    iy = np.floor((points[:, 1] - low[1]) / CELL_M).astype(int)
    ok = (ix >= 0) & (ix < nx) & (iy >= 0) & (iy < ny)
    z = points[:, 2]
    floor_seen = np.zeros((ny, nx), bool)
    sel = ok & (np.abs(z) < 0.15)
    floor_seen[iy[sel], ix[sel]] = True
    obstacle = np.zeros((ny, nx), bool)
    sel = ok & (z >= 0.1) & (z <= 1.8)
    obstacle[iy[sel], ix[sel]] = True

    floor_seen = ndimage.binary_closing(floor_seen, structure=np.ones((5, 5), bool))  # 0.2 m holes
    blocked = ndimage.binary_dilation(obstacle, structure=np.ones((5, 5), bool))  # 0.1 m
    walk = floor_seen & ~blocked
    cx = np.floor((path[:, 0] - low[0]) / CELL_M).astype(int)
    cy = np.floor((path[:, 1] - low[1]) / CELL_M).astype(int)
    camera_cells = np.zeros((ny, nx), bool)
    camera_cells[cy, cx] = True
    camera_cells = ndimage.binary_dilation(camera_cells, structure=np.ones((9, 9), bool))  # 0.2 m
    walk |= camera_cells
    labels, _ = ndimage.label(walk)
    keep = np.unique(labels[camera_cells & walk])
    walk = np.isin(labels, keep[keep > 0])
    clear = np.where(walk, np.clip(np.round(ndimage.distance_transform_edt(walk)), 1, 255), 0).astype(np.uint8)

    corners = outline(walk)
    polygon = simplify([(low[0] + x * CELL_M, low[1] + y * CELL_M) for x, y in corners], 0.1)
    polygon = [[round(float(x), 3), round(float(y), 3)] for x, y in polygon]
    ys, xs = np.nonzero(walk)
    centre = [round(float(low[0] + (xs.mean() + 0.5) * CELL_M), 3), round(float(low[1] + (ys.mean() + 0.5) * CELL_M), 3)]
    start = [round(float(path[0][0]), 3), round(float(path[0][1]), 3)]

    viewer_from_world = np.array(meta["viewer_from_world"], dtype=np.float64).reshape(4, 4)
    viewer_from_floor = viewer_from_world @ np.linalg.inv(m)
    return {
        "schema": "spacegen.nav_bundle",
        "version": 1,
        "run": scene_id,
        "units": {"floor": "metres", "frame": "x, y on the floor (y up on the map), z up, floor z = 0"},
        "grid": {
            "origin_xy": [float(low[0]), float(low[1])],
            "cell": CELL_M,
            "ny": ny,
            "nx": nx,
            "params": {"snap_limit": 0.5, "clearance_weight": 2.0, "clearance_preferred": 0.5, "source": "tools/run_scene.py: mesh floor within 0.15 m of z = 0, no mesh 0.1-1.8 m within 0.1 m, camera path free"},
            "encoding": "rle-base64",
            "clear_b64": rle(clear),
        },
        "transforms": {
            "world_to_floor": {"rotation": floor["rotation"], "origin": floor["origin"], "metres_per_unit": floor["metres_per_unit"], "formula": floor["formula"]},
            "viewer_from_world": [float(x) for x in viewer_from_world.ravel()],
            "viewer_from_world_source": "meta.json of this build",
            "viewer_fallback": {"metres_per_viewer_unit": EYE_M},
            "eye_height_m": EYE_M,
            "viewer_from_floor": [round(float(x), 9) for x in viewer_from_floor.ravel()],
        },
        "start_xy_m": start,
        "camera_path_xy_m": [[round(float(x), 3), round(float(y), 3)] for x, y in path[:: max(1, len(path) // 200)]],
        "pois": [],
        "rooms": [
            {
                "id": "Corridor",
                "label": "Corridor",
                "aliases": ["hallway", "corridor"],
                "confidence": 1.0,
                "polygon_m": polygon,
                "area_m2": round(float(walk.sum() * CELL_M**2), 2),
                "centre_m": centre,
                "pois": [],
                "standing_point": {"xy_m": start},
                "route_from_start": {"found": True, "length_m": 0.0, "reason": ""},
            }
        ],
        "doorways": [],
        "search": {"docs": []},
        "mesh": {"url": mesh_url, "frame": "floor frame, metres, z up"},
        "provenance": {"run": str(run.folder), "splat": str(run.splat), "mesh": str(run.mesh), "generated": "tools/run_scene.py (no spacegen navmap, rooms or doorways for this run)"},
    }


# --------------------------------------------------------------------------------------
# 4. POIs
# --------------------------------------------------------------------------------------


def parse_answer(answer: dict) -> list[dict] | None:
    """Detections of one answer file. The model's raw text may carry prose around a fenced JSON
    block, or a broken item; the block is found anywhere, and when it does not parse as a whole
    each {...} item is parsed on its own (broken items are skipped)."""
    value = answer
    if isinstance(answer, dict) and ("raw" in answer or answer.get("parse_error")):
        text = str(answer.get("raw", ""))
        fenced = re.search(r"```(?:json)?\s*(.*?)(?:```|$)", text, re.DOTALL)
        if fenced:
            text = fenced.group(1)
        try:
            value = json.loads(text)
        except json.JSONDecodeError:
            items = []
            for chunk in re.findall(r"\{[^{}]*\}", text):
                try:
                    items.append(json.loads(chunk))
                except json.JSONDecodeError:
                    continue
            if not items and not re.search(r"\[\s*\]", text):
                return None
            value = items
    if isinstance(value, dict):
        value = value.get("detections", value.get("pois"))
    if not isinstance(value, list):
        return None
    out = []
    for item in value:
        if not isinstance(item, dict):
            continue
        label = item.get("category", item.get("label"))
        label = label.strip().lower() if isinstance(label, str) else None
        label = ALIASES.get(label, label)
        inferred = False
        if label is None:  # the model sometimes drops the category key: infer it from its own words
            label = infer_category(item.get("text"), item.get("evidence"))
            inferred = label is not None
        box = item.get("bbox", item.get("bbox_2d"))
        if label not in CATEGORIES or not (isinstance(box, list) and len(box) == 4 and all(isinstance(x, (int, float)) for x in box)):
            continue
        x0, y0, x1, y1 = box
        if not (0 <= x0 < x1 <= 1000 and 0 <= y0 < y1 <= 1000):
            continue
        out.append({"category": label, "box": [float(x) for x in box], "text": item.get("text") if isinstance(item.get("text"), str) else None, "confidence": item.get("confidence") if item.get("confidence") in CONFIDENCE else "low", "evidence": item.get("evidence") if isinstance(item.get("evidence"), str) else None, "category_inferred": inferred})
    return out


# Keyword rules for detections without a category, checked in order on the detection's text and
# evidence. Conservative, following the run's prompt: a door is an exit only when the words say
# "exit", and a doorway counts as a room only when the words say "room".
INFER_RULES = [
    ("fire extinguisher", re.compile(r"extinguisher")),
    ("elevator", re.compile(r"\belevator|\blift\b")),
    ("stairs", re.compile(r"\bstair")),
    ("water cooler", re.compile(r"water (cooler|dispenser)|\bcooler\b")),
    ("bin", re.compile(r"\b(dust|trash|garbage|waste)?\s?bins?\b|dustbin")),
    ("exit", re.compile(r"\bexit\b")),
    ("room number", re.compile(r"\broom (number|sign|name)|\bnumber (sign|plate)|\bdoor sign")),
    ("room", re.compile(r"\broom\b.*\b(door|entrance)|\b(door|entrance)\b.*\broom\b")),
]


def infer_category(text, evidence) -> str | None:
    words = " ".join(w for w in (text, evidence) if isinstance(w, str) and w.lower() != "null").lower()
    for category, rule in INFER_RULES:
        if rule.search(words):
            return category
    return None


class Tsdf:
    """The run's TSDF volume (mesh stage, SfM units) for ray casting from a camera."""

    def __init__(self, path: Path):
        data = np.load(path)
        self.tsdf, self.weight = data["tsdf"], data["weight"]
        self.low, self.voxel = np.array(data["low"], dtype=np.float64), float(data["voxel"])

    def cast(self, origin: np.ndarray, direction: np.ndarray, far: float = 8.0) -> np.ndarray | None:
        """First crossing from outside (positive) to inside (negative) along the ray, or None."""
        t = np.arange(0.05, far, self.voxel * 0.5)
        points = origin + t[:, None] * direction
        idx = np.floor((points - self.low) / self.voxel).astype(int)
        inside = np.all((idx >= 0) & (idx < np.array(self.tsdf.shape)), axis=1)
        values = np.full(len(t), np.nan)
        i = idx[inside]
        observed = self.weight[i[:, 0], i[:, 1], i[:, 2]] > 0
        values[np.nonzero(inside)[0][observed]] = self.tsdf[i[observed, 0], i[observed, 1], i[observed, 2]]
        crossing = np.nonzero((values[:-1] > 0) & (values[1:] <= 0))[0]
        if not len(crossing):
            return None
        k = crossing[0]
        a, b = values[k], values[k + 1]
        tt = t[k] + (t[k + 1] - t[k]) * a / (a - b)
        return origin + tt * direction


def lift_by_ray(det: dict, cam: dict, tsdf: Tsdf) -> np.ndarray | None:
    """World point of a 2D box: the box centre's ray cast into the run's TSDF."""
    x0, y0, x1, y1 = det["box"]
    k = cam["K"]
    px, py = (x0 + x1) / 2000 * cam["width"], (y0 + y1) / 2000 * cam["height"]
    ray = np.array([(px - k[0, 2]) / k[0, 0], (py - k[1, 2]) / k[1, 1], 1.0])
    r = cam["w2c"][:3, :3]
    direction = r.T @ ray
    return tsdf.cast(cam["centre"], direction / np.linalg.norm(direction))


def lift(det: dict, cam: dict, prior: Path) -> np.ndarray | None:
    """World point of a 2D box: the fused depth's median over the middle of the box."""
    data = np.load(prior)
    depth, mask = data["depth"], data["mask"]
    h, w = depth.shape
    x0, y0, x1, y1 = det["box"]
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    hx, hy = max((x1 - x0) * 0.2, 6), max((y1 - y0) * 0.2, 6)
    u0, u1 = int((cx - hx) / 1000 * w), math.ceil((cx + hx) / 1000 * w)
    v0, v1 = int((cy - hy) / 1000 * h), math.ceil((cy + hy) / 1000 * h)
    region = depth[max(v0, 0) : v1, max(u0, 0) : u1]
    valid = mask[max(v0, 0) : v1, max(u0, 0) : u1] & np.isfinite(region) & (region > 0)
    if valid.sum() < 4:
        return None
    z = float(np.median(region[valid]))
    k = cam["K"]
    px, py = cx / 1000 * cam["width"], cy / 1000 * cam["height"]
    ray = np.array([(px - k[0, 2]) / k[0, 0], (py - k[1, 2]) / k[1, 1], 1.0])
    point_cam = ray * z
    r, t = cam["w2c"][:3, :3], cam["w2c"][:3, 3]
    return r.T @ (point_cam - t)


def build_pois(scene_id: str, run: Run, cams: dict, floor: dict, walk_bundle: dict, out_dir: Path) -> dict:
    """pois.json (site contract) from the run's per-frame detections, lifted and merged."""
    m = floor_matrix(floor)
    frames = json.loads((run.source_run / "frames" / "frames.json").read_text())["frames"]
    names = [f["name"] for f in sorted(frames, key=lambda f: f["source_name"])]  # the poi stage's sorted image order
    answers = sorted((run.poi / "answers").glob("*.json"))
    stats = {"answer_files": len(answers), "unreadable_answers": 0, "detections": 0, "by_depth": 0, "by_tsdf_ray": 0, "no_depth": 0}
    tsdf = Tsdf(run.mesh / "tsdf.npz")
    dets = []
    for path in answers:
        i = int(path.stem)
        try:
            parsed = parse_answer(json.loads(path.read_text()))
        except (OSError, json.JSONDecodeError):
            parsed = None  # being written right now
        if parsed is None:
            stats["unreadable_answers"] += 1
            continue
        name = names[i]
        for n, det in enumerate(parsed):
            stats["detections"] += 1
            stats["category_inferred"] = stats.get("category_inferred", 0) + bool(det.get("category_inferred"))
            point = lift(det, cams[name], run.fusion / "priors" / f"{Path(name).stem}.npz")
            if point is not None:
                stats["by_depth"] += 1
            else:  # no valid fused depth in the box (far or masked): cast the centre ray
                point = lift_by_ray(det, cams[name], tsdf)
                stats["by_tsdf_ray"] += point is not None
            if point is None:
                stats["no_depth"] += 1
                continue
            f = m[:3, :3] @ point + m[:3, 3]
            cam = m[:3, :3] @ cams[name]["centre"] + m[:3, 3]
            crop = run.poi / "crops" / f"frame-{i:06d}-detection-{n:03d}.jpg"
            area = (det["box"][2] - det["box"][0]) * (det["box"][3] - det["box"][1])
            dets.append({**det, "xyz": f, "camera": cam, "frame": name, "frame_index": i, "crop": crop if crop.exists() else None, "area": area})

    # Merge: same category within a radius (greedy, most confident and largest first).
    dets.sort(key=lambda d: (-CONFIDENCE[d["confidence"]], -d["area"]))
    clusters: list[list[dict]] = []
    for d in dets:
        radius = MERGE_RADIUS_M.get(d["category"], 0.5)
        for c in clusters:
            if c[0]["category"] == d["category"] and np.linalg.norm(np.median([x["xyz"] for x in c], axis=0) - d["xyz"]) <= radius:
                c.append(d)
                break
        else:
            clusters.append([d])

    thumbs = out_dir / "pois_thumbs"  # the name server/pois-api.ts expects next to pois.json
    thumbs.mkdir(parents=True, exist_ok=True)
    grid = walk_bundle["grid"]
    raw = np.frombuffer(base64.b64decode(grid["clear_b64"]), np.uint8)
    walk = (np.repeat(raw[0::2], raw[1::2]) > 0).reshape(grid["ny"], grid["nx"])
    wy, wx = np.nonzero(walk)
    cells = np.stack([grid["origin_xy"][0] + (wx + 0.5) * grid["cell"], grid["origin_xy"][1] + (wy + 0.5) * grid["cell"]], axis=1)

    # A real object stays in view over consecutive frames; a box seen in one frame only is
    # usually a false detection or a bad lift. Publish objects seen in at least MIN_FRAMES frames.
    singles = [c for c in clusters if len({d["frame"] for d in c}) < MIN_FRAMES]
    clusters = [c for c in clusters if len({d["frame"] for d in c}) >= MIN_FRAMES]
    stats["dropped_seen_in_one_frame"] = len(singles)
    pois = []
    used_ids: set[str] = set()
    for c in clusters:
        xyz = np.median([d["xyz"] for d in c], axis=0)
        best = c[0]
        category = best["category"]
        texts = [d["text"] for d in c if d["text"]]
        text = max(set(texts), key=texts.count) if texts else None
        label = f"{LABELS[category]} {text}" if text and category in ("room", "room number") else LABELS[category]
        # Ids from the category and the position (half metres), so a refresh keeps them while the
        # object does not move; a second object in the same spot gets -2, -3, ...
        base = f"{category.replace(' ', '-')}-x{xyz[0] * 2:+.0f}y{xyz[1] * 2:+.0f}"
        poi_id, n = base, 1
        while poi_id in used_ids:
            n += 1
            poi_id = f"{base}-{n}"
        used_ids.add(poi_id)
        # Stand between the object and where it was seen from, on walkable floor, ~1.2 m away.
        seen = np.median([d["camera"] for d in c], axis=0)
        direction = seen[:2] - xyz[:2]
        direction = direction / max(np.linalg.norm(direction), 1e-6)
        target = xyz[:2] + direction * 1.2
        stand = cells[np.argmin(np.linalg.norm(cells - target, axis=1))] if len(cells) else target
        yaw = math.atan2(direction[1], direction[0]) + math.pi / 2  # the box's long side faces the viewer
        widths = [(d["box"][2] - d["box"][0]) / 1000 * np.linalg.norm(d["xyz"] - d["camera"]) * 1.0 for d in c]
        width = float(np.clip(np.median(widths), 0.2, 2.0))
        thumb = None
        source_crop = next((d["crop"] for d in c if d["crop"] is not None), None)
        if source_crop is not None:
            thumb = f"pois_thumbs/{poi_id}.jpg"
            image = Image.open(source_crop).convert("RGB")
            image.thumbnail((256, 256))
            image.save(thumbs / f"{poi_id}.jpg", quality=85)
        confidence = max(CONFIDENCE[d["confidence"]] for d in c)
        pois.append(
            {
                "id": poi_id,
                "label": label,
                "category": category,
                "aliases": [category] + ([text] if text else []),
                "hints": [d["evidence"] for d in c if d["evidence"]][:3],
                "kind": "object",
                "confidence": confidence,
                "room": "Corridor",
                "centre_m": [round(float(v), 3) for v in xyz],
                "box": {"centre_m": [round(float(v), 3) for v in xyz], "size_m": [round(width, 2), 0.1, round(width, 2)], "yaw_rad": round(yaw, 4)},
                "standing_point": {"xy_m": [round(float(stand[0]), 3), round(float(stand[1]), 3)], "distance_m": round(float(np.linalg.norm(stand - xyz[:2])), 2)},
                "view": {"position_m": [round(float(stand[0]), 3), round(float(stand[1]), 3), EYE_M], "look_at_m": [round(float(v), 3) for v in xyz]},
                "thumbnail": thumb,
                "detections": len(c),
                "detections_category_inferred": sum(1 for d in c if d.get("category_inferred")),
                "frames": sorted({d["frame"] for d in c})[:20],
                "text_unverified": text,
                "evidence": [d["evidence"] for d in c if d["evidence"]][:5],
                "model_confidence": best["confidence"],
                "review_required": True,
            }
        )
    stats.update({"lifted": len(dets), "pois": len(pois), "by_category": {k: sum(1 for p in pois if p["category"] == k) for k in sorted(CATEGORIES)}})
    return {
        "version": 1,
        "scene": scene_id,
        "frame": "floor frame: metres, x and y on the floor, z up, floor z = 0 (nav_bundle.json transforms.world_to_floor)",
        "pois": pois,
        "stats": stats,
        "provenance": {
            "detections": str(run.poi),
            "final_stage_pois_json": (run.poi / "pois.json").exists(),
            "method": "VLM boxes per frame (unverified) lifted with the frame camera and the run's fused depth (median of the middle of the box), else the box centre's ray cast into the run's TSDF; merged by category within 0.5-1.5 m",
            "updated": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        },
        "warning": "Unverified model detections; positions are estimates and need review.",
    }


# --------------------------------------------------------------------------------------
# Steps
# --------------------------------------------------------------------------------------


def paths_for(scene: dict, root: Path) -> tuple[Path, Path, Path]:
    site = root / scene["site_dir"]
    return site, site / "build", REPO / "build" / "assets" / scene["id"]


def link_into(assets: Path, build_dir: Path, pois_dir: Path) -> None:
    assets.mkdir(parents=True, exist_ok=True)
    for f in build_dir.iterdir():
        if f.name.startswith("."):
            continue
        target = f.resolve()
        link = assets / f.name
        if link.is_symlink():
            link.unlink()
        if not link.exists():
            link.symlink_to(target)
    for name, target in (("pois.json", pois_dir / "pois.json"), ("pois_thumbs", pois_dir / "pois_thumbs")):
        link = assets / name
        if link.is_symlink():
            link.unlink()
        if not link.exists():
            link.symlink_to(target)


def do_pois(scene: dict, root: Path, run: Run) -> dict:
    site, out_root, _ = paths_for(scene, root)
    if scene.get("detect_pois") is False:
        # A clean scene: no POIs from the run's detections (the file stays, as the contract needs).
        empty = {"version": 1, "scene": scene["id"], "frame": "floor frame: metres, x and y on the floor, z up, floor z = 0", "pois": [], "stats": {}, "provenance": {"note": "detect_pois = false in the scenes file: no POIs"}}
        (site / "pois").mkdir(parents=True, exist_ok=True)
        write_atomic(site / "pois" / "pois.json", json.dumps(empty, indent=1))
        log("pois: detect_pois = false, wrote an empty pois.json")
        return {}
    meta = json.loads((out_root / scene["id"] / "meta.json").read_text())
    floor = meta["floor_frame"]
    bundle = json.loads((out_root / scene["id"] / "nav_bundle.json").read_text())
    pois = build_pois(scene["id"], run, cameras_of(run), floor, bundle, site / "pois")
    # Keep the places added in the viewer (+): kind "manual" records and the manual layer, which
    # server/pois-api.ts appends to this same file.
    current = site / "pois" / "pois.json"
    if current.exists():
        try:
            old = json.loads(current.read_text())
        except json.JSONDecodeError:
            old = {}
        manual = [q for q in old.get("pois", []) if q.get("kind") == "manual"]
        pois["pois"] += manual
        if "manual" in old:
            pois["manual"] = old["manual"]
        if old.get("search"):
            pois["search"] = {"docs": [d for d in old["search"].get("docs", []) if d.get("id") in {q["id"] for q in manual}]}
        pois["stats"]["manual_kept"] = len(manual)
    write_atomic(current, json.dumps(pois, indent=1))
    log(f"pois: {json.dumps(pois['stats'])}")
    return pois["stats"]


def do_build(scene: dict, root: Path, run: Run, skip_voxel: bool = False) -> None:
    site, out_root, assets = paths_for(scene, root)
    (site / "pois").mkdir(parents=True, exist_ok=True)
    cams = cameras_of(run)

    log("floor frame")
    floor = estimate_floor_frame(run, cams)
    write_atomic(site / "scene_frame.json", json.dumps(floor, indent=1))
    log(f"floor checks: {json.dumps(floor['checks'])}")

    # A placeholder pois.json so the build's contract check passes on the first build.
    if not (site / "pois" / "pois.json").exists():
        write_atomic(site / "pois" / "pois.json", json.dumps({"version": 1, "pois": []}))
    built = dict(scene)
    built.update(
        {
            "ply": str(run.splat / "scene.ply"),
            "cameras": str(run.splat / "cameras.json"),
            "mesh": str(run.mesh / "mesh.ply"),
            "frames": str(run.source_run / "frames" / "frames.json"),
            "frame_images": str(run.source_run / "frames" / "images"),
            "scene_frame": str(site / "scene_frame.json"),
            "pois": str(site / "pois" / "pois.json"),
        }
    )
    # Full-SH SOG needs GPU clustering (CPU clustering of 1.5M splats takes hours). While the run
    # still uses the GPU, the scene gets an SH-0 SOG (no view-dependent colour) built on CPU; once
    # the run is complete, the next refresh replaces it with the full SOG.
    complete = run.complete
    sog = out_root / scene["id"] / "scene.sog"
    meta_path = out_root / scene["id"] / "meta.json"
    old_meta = json.loads(meta_path.read_text()) if meta_path.exists() else {}
    want_sh = 3 if complete else 0
    if sog.exists() and (old_meta.get("splat", {}).get("sh_bands") != want_sh or old_meta.get("splat_source") != run.splat_files):
        sog.rename(sog.with_name("scene.old.sog"))
    built["sog_device"] = None if complete else "cpu"
    built["sog_max_sh"] = None if complete else 0
    build_scene.OUT_ROOT = out_root
    log(f"scene build ({'GPU SOG, SH 3' if complete else 'CPU, SH-0 SOG while the run uses the GPU'})")
    meta = build_scene.build_scene(built, root, skip_video=True)
    scene_dir = out_root / scene["id"]

    log("nav bundle")
    bundle = nav_bundle(scene["id"], run, cams, meta["floor_frame"], meta, "mesh_web.glb")
    write_atomic(scene_dir / "nav_bundle.json", json.dumps(bundle))
    meta["nav"] = {"url": "nav_bundle.json"}
    meta["splat"]["sh_bands"] = want_sh
    meta["splat_source"] = run.splat_files
    (sog.with_name("scene.old.sog")).unlink(missing_ok=True)
    write_atomic(scene_dir / "meta.json", json.dumps(meta, indent=1))
    build_scene.write_index()
    link_into(assets, scene_dir, site / "pois")
    index = REPO / "build" / "assets" / "index.json"
    update_index(index, meta)

    do_pois(scene, root, run)

    log("collider (Aholo voxels on CPU)")
    built["voxel_backend"] = "cpu"
    record = collider.build(built, root, skip_voxel)
    log(f"collider: {json.dumps(record['counts'])}")


def update_index(index: Path, meta: dict) -> None:
    data = json.loads(index.read_text()) if index.exists() else {"schema_version": 1, "scenes": []}
    entry = {"id": meta["id"], "title": meta["title"], "poster": f"{meta['id']}/poster.jpg", "splat_bytes": meta["splat"]["bytes"], "splat_count": meta["splat"]["count"], "video_duration_s": meta["video"]["duration_s"], "pose_count": meta["poses"]["count"]}
    data["scenes"] = [s for s in data["scenes"] if s["id"] != meta["id"]] + [entry]
    write_atomic(index, json.dumps(data))


def watch(scene: dict, root: Path, every: float) -> None:
    site, _, _ = paths_for(scene, root)
    marks = json.loads((site / "watch_state.json").read_text()) if (site / "watch_state.json").exists() else {}
    log(f"watching {scene['run_folder']} every {every:.0f} s (pid {os.getpid()})")
    while True:
        try:
            run = Run(root / scene["run_folder"])
            assets, pois = run.fingerprint("assets"), run.fingerprint("pois")
            if assets != marks.get("assets"):
                log("stage outputs changed: rebuilding the scene")
                do_build(scene, root, run)
                marks["assets"] = assets
                marks["pois"] = pois
            elif pois != marks.get("pois"):
                log("new detections: refreshing pois.json")
                do_pois(scene, root, run)
                marks["pois"] = pois
            marks["checked"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
            marks["run_status"] = run.state.get("status")
            write_atomic(site / "watch_state.json", json.dumps(marks, indent=1))
        except Exception as error:  # noqa: BLE001 - keep watching; the run may be mid-write
            log(f"refresh failed: {error!r}")
        time.sleep(every)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=["build", "pois", "watch"])
    parser.add_argument("scene")
    parser.add_argument("--every", type=float, default=300.0, help="watch: seconds between checks")
    parser.add_argument("--skip-voxel", action="store_true")
    args = parser.parse_args()
    os.environ["CUDA_VISIBLE_DEVICES"] = ""  # never the GPU: the run's pipeline uses it

    scene, root = scene_entry(args.scene)
    run = Run(root / scene["run_folder"])
    if args.command == "build":
        do_build(scene, root, run, args.skip_voxel)
    elif args.command == "pois":
        do_pois(scene, root, run)
    else:
        watch(scene, root, args.every)


if __name__ == "__main__":
    sys.exit(main())
