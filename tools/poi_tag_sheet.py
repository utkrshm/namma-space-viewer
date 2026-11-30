"""Sheets of POI tags against their source photos (after tests/browser/poi-tags.mjs).

    uv run python -m tools.poi_tag_sheet <tags dir> <answers dir> <frames.json> <frame images> <out dir>

For each POI in <tags dir>/tags.json: the capture photo of its frame with the model's boxes of
that category drawn (the poi stage's answers/<index>.json; index = the frame's position in
capture order), next to the page's view from the same camera with the POI tags.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

from PIL import Image, ImageDraw

from tools.run_scene import parse_answer


def main() -> None:
    tags_dir, answers, frames_json, images, out = (Path(a) for a in sys.argv[1:6])
    out.mkdir(parents=True, exist_ok=True)
    frames = json.loads(frames_json.read_text())["frames"]
    order = [f["name"] for f in sorted(frames, key=lambda f: f["source_name"])]
    for tag in json.loads((tags_dir / "tags.json").read_text()):
        index = order.index(tag["frame"])
        photo = Image.open(images / tag["frame"]).convert("RGB")
        draw = ImageDraw.Draw(photo)
        dets = parse_answer(json.loads((answers / f"{index:06d}.json").read_text())) or []
        for det in dets:
            if det["category"] != tag["category"]:
                continue
            x0, y0, x1, y1 = (v / 1000 * s for v, s in zip(det["box"], (photo.width, photo.height, photo.width, photo.height)))
            draw.rectangle([x0, y0, x1, y1], outline=(255, 60, 60), width=4)
            draw.text((x0 + 4, max(0, y0 - 14)), f"{det['category']} ({det['confidence']})", fill=(255, 60, 60))
        site = Image.open(tags_dir / f"{tag['id']}.png").convert("RGB")
        size = 700
        photo = photo.resize((size, round(photo.height * size / photo.width)))
        site = site.resize((size, round(site.height * size / site.width)))
        sheet = Image.new("RGB", (2 * size + 8, max(photo.height, site.height) + 30), (20, 20, 24))
        sheet.paste(photo, (0, 30))
        sheet.paste(site, (size + 8, 30))
        d = ImageDraw.Draw(sheet)
        d.text((6, 8), f"photo {tag['frame']}: model boxes ({tag['category']})", fill=(255, 220, 120))
        d.text((size + 14, 8), f"site, same camera: tag '{tag['label']}' ({tag['detections']} detections)", fill=(255, 220, 120))
        sheet.save(out / f"{tag['id']}.jpg", quality=88)
        print(out / f"{tag['id']}.jpg")


if __name__ == "__main__":
    main()
