"""Build the web viewer's per-scene assets from a namma-space-iitb checkout.

Reads (never writes) the source checkout named in tools/scenes.toml and writes, per scene,
to build/assets/<id>/ (the same layout as the R2 bucket, served at /assets/<id>/):

    scene.sog     compressed Gaussian splat (PlayCanvas SOG, full SH), still in SfM world
    capture.mp4   the source video, re-encoded for the web on the source timeline
    poster.jpg    one capture frame, for the scene picker
    minimap.png   top-down plan of the splat (RGBA), bounds in meta.json
    walkable.png  where free fly may go: inside the building's outer walls (tools/walkable.py)
    poses.json    capture camera poses in viewer coordinates, sorted by video time
    meta.json     everything the viewer needs to place the above (see docs/ASSETS.md)

and build/assets/index.json listing all scenes.

Coordinate frames
-----------------
- SfM world: arbitrary rotation and scale. Cameras are OpenCV (x right, y down, z forward)
  `world_to_camera` matrices.
- Aligned: z up, floor at z = 0, lengths in camera heights (median camera height above
  the floor, about 1.5 m for a handheld phone). Same convention as spacegen's scene frame.
- Viewer: three.js, y up, lengths in camera heights. viewer = (x, z, -y) of aligned.
  `viewer_from_world` in meta.json maps SfM world → viewer; the viewer applies it to the
  splat at runtime, so the .sog file is never re-encoded when the alignment changes.

Usage:
    uv run python -m tools.build_scene                 # all scenes
    uv run python -m tools.build_scene hostel-1       # one scene
    uv run python -m tools.build_scene --skip-video    # reuse existing capture.mp4
    uv run python -m tools.build_scene --config tools/scenes_r2.toml new-home-r2
    uv run python -m tools.build_scene --config tools/scenes_r2.toml --check       # pois.json etc.
    uv run python -m tools.build_scene --config tools/scenes_r2.toml --link-pois   # link pois.json only
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import shutil
import subprocess
import tomllib
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

from tools.mesh_web import write_mesh_web
from tools.walkable import write_walkable

REPO = Path(__file__).resolve().parent.parent
TOOLS = REPO / "tools"
CONFIG = TOOLS / "scenes.toml"
OUT_ROOT = REPO / "build" / "assets"
CACHE = REPO / "build" / "cache"

SH_C0 = 0.28209479177387814

# aligned (x, y, z up) → three.js (x, y up, z toward the viewer)
ALIGNED_TO_VIEWER = np.array([[1.0, 0.0, 0.0], [0.0, 0.0, 1.0], [0.0, -1.0, 0.0]])

# OpenCV camera axes → three.js camera axes (y up, looking down -z)
OPENCV_TO_THREE_CAMERA = np.diag([1.0, -1.0, -1.0])

MINIMAP_LONG_SIDE = 768
MINIMAP_HEIGHT_RANGE = (-0.15, 1.25)  # floor to just above eye level, in camera heights
VIDEO_LONG_SIDE = 1280


# --------------------------------------------------------------------------------------
# Inputs
# --------------------------------------------------------------------------------------


def read_ply_header(path: Path) -> tuple[int, list[tuple[str, str]], int]:
    """Vertex count, (name, type) properties and byte offset of the binary body."""
    with open(path, "rb") as f:
        lines = []
        while True:
            line = f.readline()
            if not line:
                raise ValueError(f"{path}: no end_header")
            lines.append(line.decode("ascii").strip())
            if lines[-1] == "end_header":
                break
        offset = f.tell()

    if "format binary_little_endian 1.0" not in lines:
        raise ValueError(f"{path}: only binary little-endian PLY is supported")

    count = 0
    props = []
    for line in lines:
        parts = line.split()
        if parts[:2] == ["element", "vertex"]:
            count = int(parts[2])
        elif parts[0] == "property":
            props.append((parts[2], parts[1]))
    return count, props, offset


def read_splat_points(path: Path) -> dict[str, np.ndarray]:
    """Means, opacity (0..1) and base colour (0..1) of every Gaussian in a 3DGS PLY."""
    count, props, offset = read_ply_header(path)
    types = {"float": "<f4", "double": "<f8", "uchar": "u1", "int": "<i4", "uint": "<u4"}
    dtype = np.dtype([(name, types[kind]) for name, kind in props])
    data = np.memmap(path, dtype=dtype, mode="r", offset=offset, shape=(count,))

    xyz = np.stack([data["x"], data["y"], data["z"]], axis=1).astype(np.float64)
    opacity = 1.0 / (1.0 + np.exp(-np.asarray(data["opacity"], np.float64)))
    dc = np.stack([data["f_dc_0"], data["f_dc_1"], data["f_dc_2"]], axis=1)
    color = np.clip(0.5 + SH_C0 * dc, 0.0, 1.0)

    keep = np.isfinite(xyz).all(axis=1)
    return {"xyz": xyz[keep], "opacity": opacity[keep], "color": color[keep], "count": count}


def resolve_ply(scene: dict, root: Path) -> Path:
    """Path of the scene's PLY; split PLYs are reassembled once into build/cache/."""
    if "ply" in scene:
        return root / scene["ply"]

    parts_dir = root / scene["ply_parts"]
    target = CACHE / f"{scene['id']}.ply"
    expected = (parts_dir / "scene.ply.sha256").read_text().split()[0]
    if target.exists() and sha256(target) == expected:
        return target

    CACHE.mkdir(parents=True, exist_ok=True)
    with open(target, "wb") as out:
        for part in sorted(parts_dir.glob("scene.ply.part-*")):
            with open(part, "rb") as f:
                shutil.copyfileobj(f, out)
    if sha256(target) != expected:
        raise ValueError(f"{target}: sha256 does not match {parts_dir}")
    return target


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 24), b""):
            digest.update(block)
    return digest.hexdigest()


def load_poses(scene: dict, root: Path) -> list[dict]:
    """Capture cameras with their source-video time, sorted by time."""
    cameras = json.loads((root / scene["cameras"]).read_text())
    if not cameras["camera_convention"].lower().startswith("opencv"):
        raise ValueError(f"unexpected camera convention {cameras['camera_convention']!r}")

    if scene["timestamps"] == "frames_json":
        frames = json.loads((root / scene["frames"]).read_text())["frames"]
        time_of = {f["name"]: float(f["timestamp_s"]) for f in frames}
    elif scene["timestamps"] == "source_name":
        # An image sequence whose source files are named by capture time (unix seconds): times
        # count from the first frame.
        frames = json.loads((root / scene["frames"]).read_text())["frames"]
        stamps = {f["name"]: float(Path(f["source_name"]).stem) for f in frames}
        first = min(stamps.values())
        time_of = {name: stamp - first for name, stamp in stamps.items()}
    else:
        time_of = None

    poses = []
    for cam in cameras["cameras"]:
        if time_of is not None:
            name = cam["name"]
            t = time_of[name]
            image = name
        else:
            # Publish only the pts: the clip prefix of frame_id names the source capture.
            pts = cam["frame_id"].rsplit(":", 1)[1]
            name = pts
            t = int(pts) / 90000.0
            image = cam["frame_id"].replace(":", "_") + ".png"
        poses.append(
            {
                "name": name,
                "image": image,
                "t": t,
                "w2c": np.array(cam["world_to_camera"], np.float64),
                "K": np.array(cam["intrinsics"], np.float64),
                "width": int(cam["width"]),
                "height": int(cam["height"]),
                "split": cam.get("split", "train"),
            }
        )

    poses.sort(key=lambda p: p["t"])
    return poses


# --------------------------------------------------------------------------------------
# Scene frame: world → aligned (z up, floor z = 0, camera-height units)
# --------------------------------------------------------------------------------------


def camera_centers(poses: list[dict]) -> np.ndarray:
    return np.array([-p["w2c"][:3, :3].T @ p["w2c"][:3, 3] for p in poses])


def estimate_scene_frame(poses: list[dict], points: dict) -> dict:
    """Fallback when the run has no scene_frame.json: up from the cameras, floor from points.

    Up is the cameras' mean up direction (−y in OpenCV axes), as in spacegen. The floor is
    the densest height band of opaque Gaussians below the lowest camera.
    """
    up = -np.mean([p["w2c"][1, :3] for p in poses], axis=0)
    up /= np.linalg.norm(up)
    centers = camera_centers(poses)
    mean_center = centers.mean(axis=0)
    camera_heights = (centers - mean_center) @ up

    solid = points["opacity"] > 0.3
    heights = (points["xyz"][solid] - mean_center) @ up
    below = heights[(heights < camera_heights.min()) & (heights > np.percentile(heights, 0.5))]
    hist, edges = np.histogram(below, bins=200)
    peak = int(np.argmax(hist))
    floor = 0.5 * (edges[peak] + edges[peak + 1])

    rotation = basis_with_up(up)
    return {
        "rotation": rotation,
        "origin": mean_center + floor * up,
        "camera_height": float(np.median(camera_heights) - floor),
        "source": "estimated (camera up + densest floor band)",
    }


def basis_with_up(up: np.ndarray) -> np.ndarray:
    """Any right-handed world → aligned rotation whose third row is `up`."""
    seed = np.array([1.0, 0.0, 0.0]) if abs(up[0]) < 0.9 else np.array([0.0, 1.0, 0.0])
    x = seed - (seed @ up) * up
    x /= np.linalg.norm(x)
    y = np.cross(up, x)
    return np.stack([x, y, up])


def load_scene_frame(scene: dict, root: Path, poses: list[dict], points: dict) -> dict:
    if "scene_frame" in scene:
        value = json.loads((root / scene["scene_frame"]).read_text())
        frame = {
            "rotation": np.array(value["rotation"]),
            "origin": np.array(value["origin"]),
            "camera_height": float(value["camera_height"]),
            "source": value.get("source", "scene_frame.json from the reconstruction run"),
        }
        if "metres_per_unit" in value:
            frame["metres_per_unit"] = float(value["metres_per_unit"])
    else:
        frame = estimate_scene_frame(poses, points)

    if scene.get("viewer_frame") == "nav_bundle":
        # Keep the viewer frame of the scene's nav bundle (its rooms, POIs and viewer_from_floor
        # are placed in it): the yaw is not fitted again to this splat, whose principal axes
        # differ a little. The floor frame (rotation up, origin, camera height) is the same.
        frame["rotation"] = rotation_of_bundle(root / scene["nav_bundle"], frame)
    else:
        frame["rotation"] = yaw_to_principal_axes(frame, points)
    if np.linalg.det(frame["rotation"]) < 0.999:
        raise ValueError("scene frame rotation is not a proper rotation")
    return frame


def rotation_of_bundle(bundle: Path, frame: dict) -> np.ndarray:
    """The aligned-frame rotation that gives the bundle's viewer_from_world with this frame's
    origin and camera height (viewer = ALIGNED_TO_VIEWER @ rotation / height @ (world - origin))."""
    matrix = np.array(json.loads(bundle.read_text())["transforms"]["viewer_from_world"], dtype=np.float64).reshape(4, 4)
    rotation = ALIGNED_TO_VIEWER.T @ matrix[:3, :3] * frame["camera_height"]
    offset = float(np.abs(matrix[:3, 3] + matrix[:3, :3] @ frame["origin"]).max())
    if offset > 1e-4 or abs(np.linalg.det(rotation) - 1) > 1e-4:
        raise SceneError(f"{bundle}: its viewer frame has another origin or scale than the scene frame ({offset:.2e})")
    return rotation


def yaw_to_principal_axes(frame: dict, points: dict) -> np.ndarray:
    """Spin the aligned frame about up so the plan's long axis runs left-right."""
    rotation = frame["rotation"]
    plan = (points["xyz"] - frame["origin"]) @ rotation[:2].T
    weights = points["opacity"]
    centered = plan - np.average(plan, axis=0, weights=weights)
    cov = (centered * weights[:, None]).T @ centered / weights.sum()
    _, vectors = np.linalg.eigh(cov)
    major = vectors[:, 1]
    angle = math.atan2(major[1], major[0])

    c, s = math.cos(angle), math.sin(angle)
    spin = np.array([[c, s, 0.0], [-s, c, 0.0], [0.0, 0.0, 1.0]])
    return spin @ rotation


def viewer_from_world(frame: dict) -> np.ndarray:
    """4×4 SfM world → viewer (three.js y-up, camera-height units)."""
    linear = ALIGNED_TO_VIEWER @ frame["rotation"] / frame["camera_height"]
    matrix = np.eye(4)
    matrix[:3, :3] = linear
    matrix[:3, 3] = -linear @ frame["origin"]
    return matrix


# --------------------------------------------------------------------------------------
# Outputs
# --------------------------------------------------------------------------------------


def quaternion_xyzw(rotation: np.ndarray) -> list[float]:
    """Unit quaternion (x, y, z, w) of a 3×3 rotation matrix."""
    m = rotation
    trace = m[0, 0] + m[1, 1] + m[2, 2]
    if trace > 0:
        s = 2.0 * math.sqrt(trace + 1.0)
        q = [(m[2, 1] - m[1, 2]) / s, (m[0, 2] - m[2, 0]) / s, (m[1, 0] - m[0, 1]) / s, s / 4]
    elif m[0, 0] > m[1, 1] and m[0, 0] > m[2, 2]:
        s = 2.0 * math.sqrt(1.0 + m[0, 0] - m[1, 1] - m[2, 2])
        q = [s / 4, (m[0, 1] + m[1, 0]) / s, (m[0, 2] + m[2, 0]) / s, (m[2, 1] - m[1, 2]) / s]
    elif m[1, 1] > m[2, 2]:
        s = 2.0 * math.sqrt(1.0 + m[1, 1] - m[0, 0] - m[2, 2])
        q = [(m[0, 1] + m[1, 0]) / s, s / 4, (m[1, 2] + m[2, 1]) / s, (m[0, 2] - m[2, 0]) / s]
    else:
        s = 2.0 * math.sqrt(1.0 + m[2, 2] - m[0, 0] - m[1, 1])
        q = [(m[0, 2] + m[2, 0]) / s, (m[1, 2] + m[2, 1]) / s, s / 4, (m[1, 0] - m[0, 1]) / s]
    q = np.array(q) / np.linalg.norm(q)
    return [round(float(v), 6) for v in q]


def viewer_poses(poses: list[dict], frame: dict, matrix: np.ndarray) -> list[dict]:
    """Capture cameras as three.js camera position / quaternion / vertical FOV."""
    rotation = ALIGNED_TO_VIEWER @ frame["rotation"]
    out = []
    for p in poses:
        world_rotation = p["w2c"][:3, :3].T
        center = -world_rotation @ p["w2c"][:3, 3]
        position = matrix[:3, :3] @ center + matrix[:3, 3]
        camera_rotation = rotation @ world_rotation @ OPENCV_TO_THREE_CAMERA

        fy = p["K"][1, 1]
        fov = math.degrees(2.0 * math.atan(p["height"] / (2.0 * fy)))
        out.append(
            {
                "t": round(p["t"], 4),
                "name": p["name"],
                "p": [round(float(v), 5) for v in position],
                "q": quaternion_xyzw(camera_rotation),
                "fov": round(fov, 3),
                "aspect": round(p["width"] / p["height"], 5),
                "split": p["split"],
            }
        )
    return out


def write_minimap(points: dict, matrix: np.ndarray, poses: list[dict], path: Path) -> dict:
    """Top-down RGBA plan: opacity-weighted mean colour, alpha from splat density.

    Image right = viewer +x, image down = viewer +z (so image up is the default forward,
    −z). Only Gaussians from the floor to just above eye height are drawn, so the ceiling
    does not cover the plan.
    """
    xyz = points["xyz"] @ matrix[:3, :3].T + matrix[:3, 3]
    low, high = MINIMAP_HEIGHT_RANGE
    keep = (xyz[:, 1] > low) & (xyz[:, 1] < high) & (points["opacity"] > 0.05)
    plan = xyz[keep][:, [0, 2]]
    weights = points["opacity"][keep]
    colors = points["color"][keep]

    solid = weights > 0.3
    cameras = np.array([[p["p"][0], p["p"][2]] for p in poses])
    lo = np.minimum(np.percentile(plan[solid], 0.5, axis=0), cameras.min(axis=0))
    hi = np.maximum(np.percentile(plan[solid], 99.5, axis=0), cameras.max(axis=0))
    pad = 0.04 * (hi - lo).max()
    lo, hi = lo - pad, hi + pad

    size = hi - lo
    scale = MINIMAP_LONG_SIDE / size.max()
    width, height = (math.ceil(v * scale) for v in size)
    cols = np.clip(((plan[:, 0] - lo[0]) * scale).astype(int), 0, width - 1)
    rows = np.clip(((plan[:, 1] - lo[1]) * scale).astype(int), 0, height - 1)
    index = rows * width + cols

    weight_sum = np.bincount(index, weights, width * height)
    color_sum = np.stack(
        [np.bincount(index, weights * colors[:, c], width * height) for c in range(3)], axis=1
    )
    mean_color = color_sum / np.maximum(weight_sum, 1e-9)[:, None]
    knee = np.percentile(weight_sum[weight_sum > 0], 60)
    alpha = 1.0 - np.exp(-weight_sum / knee)

    rgba = np.concatenate([mean_color * alpha[:, None], alpha[:, None]], axis=1)
    rgba = (rgba.reshape(height, width, 4) * 255).astype(np.uint8)
    image = Image.fromarray(rgba, "RGBA").filter(ImageFilter.GaussianBlur(0.6))
    premultiplied = np.asarray(image).astype(np.float64)
    a = np.maximum(premultiplied[..., 3:4], 1)
    premultiplied[..., :3] = np.clip(premultiplied[..., :3] * 255 / a, 0, 255)
    Image.fromarray(premultiplied.astype(np.uint8), "RGBA").save(path, optimize=True)

    return {
        "url": path.name,
        "width": width,
        "height": height,
        "x": [round(float(lo[0]), 4), round(float(hi[0]), 4)],
        "z": [round(float(lo[1]), 4), round(float(hi[1]), 4)],
    }


def scene_bounds(points: dict, matrix: np.ndarray) -> dict:
    solid = points["opacity"] > 0.3
    xyz = points["xyz"][solid] @ matrix[:3, :3].T + matrix[:3, 3]
    lo = np.percentile(xyz, 1, axis=0)
    hi = np.percentile(xyz, 99, axis=0)
    return {"min": [round(float(v), 4) for v in lo], "max": [round(float(v), 4) for v in hi]}


def write_sog(ply: Path, out: Path, device: str | None = None, max_sh: int | None = None) -> None:
    """PLY → SOG with PlayCanvas splat-transform (keeps all SH bands; NaNs dropped). `device`:
    the SH clustering device ("cpu" keeps the GPU free), default splat-transform's choice."""
    if out.exists():
        return
    subprocess.run(
        # By path: Aholo's splat-transform (tools/collider.py) has the same bin name.
        [
            "node", "node_modules/@playcanvas/splat-transform/bin/cli.mjs", "-q", "-w",
            *(["-g", device] if device else []), "-N", str(ply),
            *(["-H", str(max_sh)] if max_sh is not None else []), str(out),
        ],
        check=True,
        cwd=REPO,
    )


def probe_video(path: Path) -> dict:
    if not shutil.which("ffprobe"):
        from tools import video_av  # PyAV fallback, see tools/video_av.py

        return video_av.probe(path)
    result = subprocess.run(
        [
            "ffprobe", "-v", "error", "-select_streams", "v:0",
            "-show_entries", "stream=width,height,avg_frame_rate:format=duration",
            "-of", "json", str(path),
        ],
        check=True, capture_output=True, text=True,
    )  # fmt: skip
    info = json.loads(result.stdout)
    stream = info["streams"][0]
    num, den = (int(v) for v in stream["avg_frame_rate"].split("/"))
    return {
        "width": int(stream["width"]),
        "height": int(stream["height"]),
        "fps": round(num / den, 3),
        "duration_s": round(float(info["format"]["duration"]), 3),
    }


def write_video(source: Path, out: Path) -> None:
    """Web copy of the capture: autorotated, ≤30 fps, 1 s keyframes, same timeline.

    The fps filter keeps presentation times in seconds, so a pose's `timestamp_s` in the
    source video is the same moment in this file. Short keyframe intervals make scrubbing
    and pose-synced seeking fast.
    """
    if not shutil.which("ffmpeg"):
        from tools import video_av  # PyAV fallback, see tools/video_av.py

        video_av.write_video(source, out, VIDEO_LONG_SIDE)
        return
    long_side = VIDEO_LONG_SIDE
    scale = f"scale='if(gt(iw,ih),{long_side},-2)':'if(gt(iw,ih),-2,{long_side})'"
    subprocess.run(
        [
            "ffmpeg", "-y", "-loglevel", "error", "-i", str(source), "-an",
            "-vf", f"fps=30,{scale}",
            "-c:v", "libx264", "-preset", "slow", "-crf", "23",
            "-maxrate", "3M", "-bufsize", "6M",
            "-g", "30", "-keyint_min", "30", "-sc_threshold", "0",
            "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(out),
        ],
        check=True,
    )  # fmt: skip


def write_poster(video: Path, t: float, out: Path) -> None:
    if not shutil.which("ffmpeg"):
        from tools import video_av  # PyAV fallback, see tools/video_av.py

        video_av.write_poster(video, t, out)
        return
    subprocess.run(
        [
            "ffmpeg", "-y", "-loglevel", "error", "-ss", f"{t:.3f}", "-i", str(video),
            "-frames:v", "1", "-vf", "scale=360:-2", "-q:v", "4", str(out),
        ],
        check=True,
    )  # fmt: skip


# --------------------------------------------------------------------------------------
# Driver
# --------------------------------------------------------------------------------------


class SceneError(Exception):
    """A scene's inputs or built assets break the contract in docs/ASSETS.md."""


def scene_pois_source(scene: dict, root: Path) -> Path:
    """The scene's pois.json (required): `pois` in the scenes file, relative to source_root."""
    if "pois" not in scene:
        raise SceneError(f"[{scene['id']}] no `pois` in the scenes file: every scene needs a pois.json")
    path = (root / scene["pois"]).resolve()
    problems = pois_file_problems(path)
    if problems:
        raise SceneError(f"[{scene['id']}] {path}: {'; '.join(problems)}")
    return path


def pois_file_problems(path: Path) -> list[str]:
    """What is wrong with a pois.json (empty list when it is usable)."""
    if not path.exists():
        return ["pois.json is missing (required, see docs/ASSETS.md)"]
    try:
        data = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError) as error:
        return [f"pois.json cannot be read: {error}"]
    if not isinstance(data, dict) or not isinstance(data.get("pois"), list):
        return ["pois.json has no `pois` list"]
    bad = [p.get("id") for p in data["pois"] if not (isinstance(p, dict) and p.get("id") and p.get("label") and isinstance(p.get("centre_m"), list))]
    return [f"POIs without id, label or centre_m: {bad[:5]}"] if bad else []


def link_pois(source: Path, out: Path) -> None:
    """Link the scene's pois.json (and the pictures of added POIs next to it) into its assets."""
    for name, target in (("pois.json", source), ("pois_thumbs", source.parent / "pois_thumbs")):
        link = out / name
        if name == "pois_thumbs" and not target.exists():
            continue
        if link.is_symlink() or link.exists():
            if link.is_symlink() and link.resolve() == target.resolve():
                continue
            if link.is_dir() and not link.is_symlink():
                raise SceneError(f"{link} is a folder; move its pictures next to {source} and link it")
            link.unlink()
        link.symlink_to(target)


def check_scene(out: Path) -> list[str]:
    """Problems of a built scene folder; pois.json is required."""
    problems = []
    for name in ("meta.json", "poses.json", "scene.sog", "pois.json"):
        if not (out / name).exists():
            problems.append(f"{name} is missing")
    if (out / "pois.json").exists():
        problems += pois_file_problems(out / "pois.json")
    return problems


def build_scene(scene: dict, root: Path, skip_video: bool) -> dict:
    out = OUT_ROOT / scene["id"]
    pois = scene_pois_source(scene, root)  # fail before the slow steps when it is missing
    out.mkdir(parents=True, exist_ok=True)
    print(f"[{scene['id']}] reading sources")

    ply = resolve_ply(scene, root)
    points = read_splat_points(ply)
    poses = load_poses(scene, root)

    frame = load_scene_frame(scene, root, poses, points)
    matrix = viewer_from_world(frame)
    camera_poses = viewer_poses(poses, frame, matrix)
    print(f"[{scene['id']}] {points['count']:,} splats, {len(poses)} poses, {frame['source']}")

    minimap = write_minimap(points, matrix, camera_poses, out / "minimap.png")
    bounds = scene_bounds(points, matrix)
    walkable = write_walkable(
        points["xyz"] @ matrix[:3, :3].T + matrix[:3, 3],
        points["opacity"],
        camera_poses,
        minimap,
        bounds["max"][1],
        out / "walkable.png",
    )
    print(f"[{scene['id']}] walkable: {walkable['share']:.0%} of the plan")
    (out / "poses.json").write_text(
        json.dumps(
            {
                "convention": "three.js camera (y up, looking down -z) in viewer coordinates",
                "frames": camera_poses,
            },
            separators=(",", ":"),
        )
    )

    print(f"[{scene['id']}] splat → SOG")
    # sog_max_sh: drop the SH bands above it (SH 0 needs no clustering: fast on CPU).
    write_sog(ply, out / "scene.sog", scene.get("sog_device"), scene.get("sog_max_sh"))

    video = out / "capture.mp4"
    if not (skip_video and video.exists()):
        print(f"[{scene['id']}] encoding video")
        if scene.get("video_from_frames"):
            # An image sequence: the frames in time order, each shown until the next one.
            from tools import video_av

            images = root / scene["frame_images"]
            video_av.write_video_from_images([(p["t"], images / p["image"]) for p in poses], video, VIDEO_LONG_SIDE)
        else:
            write_video(root / scene["video"], video)
    write_poster(video, scene.get("start_t", camera_poses[0]["t"]), out / "poster.jpg")
    video_info = probe_video(video)

    meta = {
        "schema_version": 1,
        "id": scene["id"],
        "title": scene["title"],
        "units": "camera heights (median phone height above the floor, about 1.5 m)",
        "viewer_from_world": [round(float(v), 9) for v in matrix.flatten()],
        "viewer_from_world_layout": "row-major 4x4, SfM world → viewer (three.js y up)",
        "scene_frame_source": frame["source"],
        "camera_height_world_units": frame["camera_height"],
        "splat": {
            "url": "scene.sog",
            "bytes": (out / "scene.sog").stat().st_size,
            "count": points["count"],
            "source_ply_bytes": ply.stat().st_size,
            "sh_bands": scene.get("sog_max_sh", 3),
        },
        "video": {"url": "capture.mp4", "bytes": video.stat().st_size, **video_info},
        "poster": "poster.jpg",
        "poses": {"url": "poses.json", "count": len(camera_poses)},
        "start_t": float(scene.get("start_t", camera_poses[0]["t"])),
        "minimap": minimap,
        "bounds": bounds,
        "walkable": walkable,
    }
    # The scene mesh (optional `mesh`, a floor-frame PLY): its web copy for the Mesh view, the
    # collider and the sight lines; and the navigation bundle (optional `nav_bundle`), linked with
    # its pictures. The bundle's own `mesh.url` is mesh_web.glb, next to it in the scene folder.
    floor_frame = None
    if "metres_per_unit" in frame:
        # The floor frame (metres, z up, floor z = 0) of this build: the aligned frame above in
        # metres. Recorded in meta.json for the scene's nav bundle and collider.
        unit = float(frame["metres_per_unit"])
        floor_frame = {
            "rotation": frame["rotation"].tolist(),
            "origin": frame["origin"].tolist(),
            "metres_per_unit": unit,
            "formula": "floor = (world - origin) @ rotation.T * metres_per_unit",
        }
        meta["floor_frame"] = floor_frame
    if "mesh" in scene:
        print(f"[{scene['id']}] mesh → mesh_web.glb")
        transform = None
        if scene.get("mesh_frame") == "world":
            if floor_frame is None:
                raise SceneError("mesh_frame = \"world\" needs metres_per_unit in the scene frame")
            transform = np.eye(4)
            transform[:3, :3] = unit * frame["rotation"]
            transform[:3, 3] = -unit * frame["rotation"] @ frame["origin"]
        info = write_mesh_web(root / scene["mesh"], out / "mesh_web.glb", transform=transform)
        meta["mesh"] = {"url": "mesh_web.glb", "frame": "floor frame, metres, z up", "faces": info["faces"], "source": info["source"]}
    if "nav_bundle" in scene:
        bundle = root / scene["nav_bundle"]
        link_file(bundle, out / "nav_bundle.json")
        for name in ("thumbs", "room_thumbs"):
            if (bundle.parent / name).exists():
                link_file(bundle.parent / name, out / name)
        meta["nav"] = {"url": "nav_bundle.json"}
        check_bundle_frame(bundle, meta)
    (out / "meta.json").write_text(json.dumps(meta, indent=1))
    link_pois(pois, out)
    return meta


def link_file(target: Path, link: Path) -> None:
    """`link` → `target` (replacing an older link; a real file or folder there is an error)."""
    if link.is_symlink():
        link.unlink()
    elif link.exists():
        raise SceneError(f"{link} exists and is not a link")
    link.symlink_to(target.resolve())


def check_bundle_frame(bundle: Path, meta: dict) -> None:
    """The bundle's viewer_from_world must be the matrix this build placed the splat with."""
    theirs = np.array(json.loads(bundle.read_text())["transforms"]["viewer_from_world"], dtype=np.float64)
    ours = np.array(meta["viewer_from_world"], dtype=np.float64)
    difference = float(np.abs(theirs - ours).max())
    meta["nav_frame_check"] = {"max_abs_difference": difference}
    if difference > 1e-5:
        raise SceneError(f"nav bundle {bundle} has another viewer_from_world (max difference {difference:.2e})")


def write_index() -> None:
    """index.json lists every scene of every tools/scenes*.toml whose meta.json is built."""
    scenes = []
    configs = [tomllib.loads(path.read_text()) for path in sorted(TOOLS.glob("scenes*.toml"))]
    for scene in (scene for config in configs for scene in config["scene"]):
        meta_path = OUT_ROOT / scene["id"] / "meta.json"
        if not meta_path.exists():
            continue
        meta = json.loads(meta_path.read_text())
        scenes.append(
            {
                "id": meta["id"],
                "title": meta["title"],
                "poster": f"{meta['id']}/poster.jpg",
                "splat_bytes": meta["splat"]["bytes"],
                "splat_count": meta["splat"]["count"],
                "video_duration_s": meta["video"]["duration_s"],
                "pose_count": meta["poses"]["count"],
            }
        )
    (OUT_ROOT / "index.json").write_text(json.dumps({"schema_version": 1, "scenes": scenes}))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("ids", nargs="*", help="scene ids to build (default: all)")
    parser.add_argument("--skip-video", action="store_true", help="reuse capture.mp4")
    parser.add_argument(
        "--config", type=Path, default=CONFIG, help="scenes file (default: tools/scenes.toml)"
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="build nothing; check the built scenes (pois.json required) and exit 1 on a problem",
    )
    parser.add_argument("--assets", type=Path, default=None, help="built assets folder (default: build/assets)")
    parser.add_argument(
        "--link-pois",
        action="store_true",
        help="build nothing; link each scene's pois.json (from the scenes file) into its assets",
    )
    args = parser.parse_args()

    global OUT_ROOT
    if args.assets is not None:
        OUT_ROOT = args.assets.resolve()
    config = tomllib.loads(args.config.read_text())
    root = (args.config.parent / config["source_root"]).resolve()
    selected = [s for s in config["scene"] if not args.ids or s["id"] in args.ids]

    if args.check or args.link_pois:
        failed = False
        for scene in selected:
            try:
                if args.link_pois:
                    link_pois(scene_pois_source(scene, root), OUT_ROOT / scene["id"])
                problems = check_scene(OUT_ROOT / scene["id"])
                if "pois" not in scene:
                    problems.append("no `pois` in the scenes file")
            except SceneError as error:
                problems = [str(error)]
            failed |= bool(problems)
            print(f"[{scene['id']}] {'FAIL: ' + '; '.join(problems) if problems else 'ok'}")
        return 1 if failed else 0

    for scene in selected:
        try:
            build_scene(scene, root, args.skip_video)
        except SceneError as error:
            print(f"error: {error}")
            return 1

    write_index()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
