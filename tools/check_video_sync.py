"""Visual check: the web video at each pose's time vs the frame the pose was solved from.

Writes build/checks/<id>_video_sync.jpg: pairs of (source frame | web capture.mp4 at the
pose's `t`) for a few poses spread over the capture. If the timeline was kept, each pair
shows the same moment.

    uv run python -m tools.check_video_sync vyas-room
"""

from __future__ import annotations

import io
import json
import subprocess
import sys
import tomllib
from pathlib import Path

from PIL import Image, ImageDraw

from tools.build_scene import CONFIG, OUT_ROOT, REPO

SAMPLES = 6
TILE_HEIGHT = 360


def frame_at(video, t: float) -> Image.Image:
    result = subprocess.run(
        [
            "ffmpeg", "-loglevel", "error", "-ss", f"{t:.4f}", "-i", str(video),
            "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "-",
        ],
        check=True, capture_output=True,
    )  # fmt: skip
    return Image.open(io.BytesIO(result.stdout)).convert("RGB")


def find_image(folder: Path, name: str) -> Path | None:
    """Source frame image of a pose, if the run kept one.

    Names are either file names ("00273.jpg") or coorg frame ids ("coorg_bnb:<pts>", saved
    as coorg_bnb_<pts>.jpg/.png in geometry_frames/ or appearance_frames/).
    """
    if ":" not in name:
        path = folder / name
        return path if path.exists() else None
    stem = name.replace(":", "_")
    for directory in (folder, *folder.parent.glob("*_frames")):
        for suffix in (".jpg", ".png"):
            if (directory / f"{stem}{suffix}").exists():
                return directory / f"{stem}{suffix}"
    return None


def fit(image: Image.Image) -> Image.Image:
    width = round(image.width * TILE_HEIGHT / image.height)
    return image.resize((width, TILE_HEIGHT))


def main() -> int:
    scene_id = sys.argv[1]
    config = tomllib.loads(CONFIG.read_text())
    scene = next(s for s in config["scene"] if s["id"] == scene_id)
    root = (CONFIG.parent / config["source_root"]).resolve()
    frames = json.loads((OUT_ROOT / scene_id / "poses.json").read_text())["frames"]

    folder = root / scene["frame_images"]
    with_images = [(pose, image) for pose in frames if (image := find_image(folder, pose["name"]))]
    picks = [with_images[round(i * (len(with_images) - 1) / (SAMPLES - 1))] for i in range(SAMPLES)]
    tiles = []
    for pose, source in picks:
        left = fit(Image.open(source).convert("RGB"))
        right = fit(frame_at(OUT_ROOT / scene_id / "capture.mp4", pose["t"]))
        tile = Image.new("RGB", (left.width + right.width + 4, TILE_HEIGHT + 20), "white")
        tile.paste(left, (0, 20))
        tile.paste(right, (left.width + 4, 20))
        ImageDraw.Draw(tile).text((4, 4), f"{pose['name']}  t={pose['t']:.2f}s", fill="black")
        tiles.append(tile)

    sheet = Image.new("RGB", (sum(t.width for t in tiles), tiles[0].height), "white")
    x = 0
    for tile in tiles:
        sheet.paste(tile, (x, 0))
        x += tile.width
    out = REPO / "build" / "checks" / f"{scene_id}_video_sync.jpg"
    out.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(out, quality=85)
    print(out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
