"""Score renders of held-out capture views against the real photos (Spark vs Aholo).

    uv run python -m tools.photo_score <photos dir> <out dir> <name>=<renders dir> [<name>=<dir> ...]

<photos dir> holds the undistorted capture frames (spacegen's sfm/undistorted/images/<frame>.jpg);
each renders dir holds <frame>.png made at the capture pose and field of view
(tests/browser/aholo-compare.mjs, `photo/`). The photo is resized to the render's size. Per frame
and on average: PSNR (dB), SSIM (Gaussian window, sigma 1.5, on luminance) and the sharpness
ratio (variance of the Laplacian of the render / of the photo; 1 = as sharp as the photo).
Writes <out dir>/photo_scores.json and <out dir>/photo_<frame>.jpg (photo | render | render).
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage


def luminance(rgb: np.ndarray) -> np.ndarray:
    return rgb @ np.array([0.299, 0.587, 0.114])


def psnr(a: np.ndarray, b: np.ndarray) -> float:
    mse = np.mean((a - b) ** 2)
    return float(10 * np.log10(1.0 / max(mse, 1e-12)))


def ssim(a: np.ndarray, b: np.ndarray) -> float:
    c1, c2 = 0.01**2, 0.03**2
    blur = lambda x: ndimage.gaussian_filter(x, 1.5)
    mu_a, mu_b = blur(a), blur(b)
    var_a = blur(a * a) - mu_a**2
    var_b = blur(b * b) - mu_b**2
    cov = blur(a * b) - mu_a * mu_b
    s = ((2 * mu_a * mu_b + c1) * (2 * cov + c2)) / ((mu_a**2 + mu_b**2 + c1) * (var_a + var_b + c2))
    return float(s.mean())


def sharpness(gray: np.ndarray) -> float:
    return float(ndimage.laplace(gray).var())


def main() -> None:
    photos, out = Path(sys.argv[1]), Path(sys.argv[2])
    sets = dict(arg.split("=", 1) for arg in sys.argv[3:])
    out.mkdir(parents=True, exist_ok=True)
    names = sorted(p.stem for p in Path(next(iter(sets.values()))).glob("*.png"))
    result: dict = {"frames": {}, "mean": {}}
    for name in names:
        renders = {k: Image.open(Path(d) / f"{name}.png").convert("RGB") for k, d in sets.items()}
        size = next(iter(renders.values())).size
        photo = Image.open(photos / f"{name}.jpg").convert("RGB").resize(size, Image.LANCZOS)
        p = np.asarray(photo, dtype=np.float64) / 255
        row = {}
        for key, image in renders.items():
            r = np.asarray(image, dtype=np.float64) / 255
            row[key] = {
                "psnr_db": round(psnr(r, p), 3),
                "ssim": round(ssim(luminance(r), luminance(p)), 4),
                "sharpness_vs_photo": round(sharpness(luminance(r)) / sharpness(luminance(p)), 3),
            }
        result["frames"][name] = row

        tiles = [("photo (held out)", photo)] + [(f"{k}  PSNR {row[k]['psnr_db']:.2f}  SSIM {row[k]['ssim']:.3f}", v) for k, v in renders.items()]
        sheet = Image.new("RGB", (size[0] * len(tiles) + 6 * (len(tiles) - 1), size[1] + 28), (20, 20, 24))
        draw = ImageDraw.Draw(sheet)
        for i, (label, tile) in enumerate(tiles):
            sheet.paste(tile, (i * (size[0] + 6), 28))
            draw.text((i * (size[0] + 6) + 4, 8), label, fill=(255, 220, 120))
        sheet.save(out / f"photo_{name}.jpg", quality=90)

    for key in sets:
        values = [result["frames"][n][key] for n in names]
        result["mean"][key] = {m: round(float(np.mean([v[m] for v in values])), 4) for m in values[0]}
    (out / "photo_scores.json").write_text(json.dumps(result, indent=1))
    print(json.dumps(result["mean"], indent=1))


if __name__ == "__main__":
    main()
