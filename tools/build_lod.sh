#!/usr/bin/env bash
# Build the chunk LOD bundle of a built scene, for the phone app's streaming.
#
#   tools/build_lod.sh <scene-id>
#
# Splits build/assets/<scene-id>/scene.sog into blocks (columns: never split along the vertical,
# so a block holds a part of the floor plan from floor to ceiling) with five levels each
# (100, 50, 25, 5 and 1 % of the splats; the two coarsest are always loaded), with Aholo's
# splat-transform `lod:auto-chunk`. Writes build/assets/<scene-id>/lod/ (lod-meta.json and
# chunk_<n>.esz) and adds {"lod": {"url": "lod/lod-meta.json", ...}} to the scene's meta.json.
# CPU, about a minute for 2.6 M splats.
set -euo pipefail

if [ $# -lt 1 ]; then
  sed -n '2,/^set /p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
  exit 1
fi

ID=$1
cd "$(dirname "$0")/.."
OUT=build/assets/$ID
[ -f "$OUT/meta.json" ] || { echo "build the scene first: $OUT/meta.json is missing" >&2; exit 1; }

# The SfM world's vertical axis is the one viewer_from_world maps onto viewer y (up).
AXIS=$(python3 - "$OUT/meta.json" <<'PY'
import json, sys
m = json.load(open(sys.argv[1]))["viewer_from_world"]
row = [abs(v) for v in m[4:7]]
print("XYZ"[row.index(max(row))])
PY
)
node node_modules/@manycore/aholo-splat-transform/bin/cli.js lod:auto-chunk --type esz --split-normal "$AXIS" "$OUT/scene.sog" "$OUT/lod"

python3 - "$OUT" <<'PY'
import json, os, sys
out = sys.argv[1]
lod = json.load(open(f"{out}/lod/lod-meta.json"))
size = sum(os.path.getsize(f"{out}/lod/{name}") for name in os.listdir(f"{out}/lod"))
meta_path = f"{out}/meta.json"
meta = json.load(open(meta_path))
meta["lod"] = {"url": "lod/lod-meta.json", "blocks": len(lod["tree"]), "levels": lod["levels"], "bytes": size}
json.dump(meta, open(meta_path, "w"), indent=1)
print("lod:", meta["lod"])
PY
