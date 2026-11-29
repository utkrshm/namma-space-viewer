"""Side-by-side sheets of two screenshot folders (for the Spark | Aholo comparison).

    uv run python -m tools.side_by_side <left dir> <right dir> <out dir> [--labels Spark Aholo]
        [--crop x0 y0 x1 y1] [--scale 0.5]

For every PNG name present in both folders, writes <out dir>/<name>.jpg: the two images next to
each other, each with its label, and with --crop the same crop of both at full size below them.
"""

from __future__ import annotations

import argparse
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

GAP = 8
BAR = 34


def font(size: int) -> ImageFont.ImageFont:
    for name in ("DejaVuSans-Bold.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            continue
    return ImageFont.load_default()


def sheet(left: Image.Image, right: Image.Image, labels: list[str], title: str, scale: float, crop: tuple[int, int, int, int] | None) -> Image.Image:
    w, h = int(left.width * scale), int(left.height * scale)
    rows = [(left.resize((w, h), Image.LANCZOS), right.resize((w, h), Image.LANCZOS))]
    if crop:
        rows.append((left.crop(crop), right.crop(crop)))
    width = 2 * max(r[0].width for r in rows) + GAP
    height = BAR + sum(r[0].height + GAP for r in rows)
    out = Image.new("RGB", (width, height), (24, 24, 28))
    draw = ImageDraw.Draw(out)
    big = font(20)
    draw.text((10, 6), title, fill=(230, 230, 230), font=big)
    y = BAR
    for a, b in rows:
        x2 = width - b.width
        out.paste(a, (0, y))
        out.paste(b, (x2, y))
        for x, label in ((0, labels[0]), (x2, labels[1])):
            draw.rectangle([x, y, x + 12 * len(label) + 16, y + 28], fill=(0, 0, 0))
            draw.text((x + 8, y + 3), label, fill=(255, 210, 90), font=big)
        y += a.height + GAP
    return out


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("left", type=Path)
    parser.add_argument("right", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--labels", nargs=2, default=["Spark", "Aholo"])
    parser.add_argument("--crop", nargs=4, type=int, default=None)
    parser.add_argument("--scale", type=float, default=0.5)
    args = parser.parse_args()

    args.out.mkdir(parents=True, exist_ok=True)
    names = sorted(p.name for p in args.left.glob("*.png") if (args.right / p.name).exists())
    for name in names:
        left = Image.open(args.left / name).convert("RGB")
        right = Image.open(args.right / name).convert("RGB")
        crop = tuple(args.crop) if args.crop else None
        out = sheet(left, right, args.labels, name.removesuffix(".png"), args.scale, crop)
        out.save(args.out / name.replace(".png", ".jpg"), quality=90)
        print(args.out / name.replace(".png", ".jpg"))


if __name__ == "__main__":
    main()
