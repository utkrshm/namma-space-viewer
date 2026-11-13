#!/usr/bin/env bash
# Add the navigation bundle (POIs, rooms, walkable grid, thumbnails) to a built scene.
#
#   tools/add_nav_bundle.sh <scene-id> <nav dir> <pois dir>
#
#   SPACEGEN=<spacegen checkout>   (default ../namma-space-iitb/spacegen)
#   PYTHON=<interpreter with spacegen's requirements>   (default python3)
#
# <nav dir> holds grid.json + grid.npz (spacegen scripts/navmap.py); <pois dir> holds
# pois.json + thumbs/ (scripts/pois.py). BOTH MUST COME FROM THE SAME RUN AS THE SCENE'S SPLAT
# (same SfM world). The scene must be built first: the exporter reads its meta.json for the
# exact viewer-space matrix and adds {"nav": {"url": "nav_bundle.json"}} to it.
# Writes build/assets/<scene-id>/nav_bundle.json and thumbs/<poi id>.jpg. CPU only.
#
# To bake names from the viewer's "Edit names" export into the next build, rebuild the POIs
# first: scripts/pois.py <run> --manual <exported file> --nav <nav dir> --out <pois dir>.
set -euo pipefail

if [ $# -lt 3 ]; then
  sed -n '2,/^set /p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
  exit 1
fi

ID=$1 NAV=$2 POIS=$3
cd "$(dirname "$0")/.."
SPACEGEN=${SPACEGEN:-../namma-space-iitb/spacegen}
PYTHON=${PYTHON:-python3}
OUT=build/assets/$ID

[ -f "$OUT/meta.json" ] || { echo "build the scene first: $OUT/meta.json is missing" >&2; exit 1; }

export PYTHONPATH="$SPACEGEN/src${PYTHONPATH:+:$PYTHONPATH}"
"$PYTHON" "$SPACEGEN/scripts/export_viewer_bundle.py" "$ID" \
  --nav "$NAV" --pois "$POIS" --out "$OUT" \
  --viewer-meta "$OUT/meta.json" --add-to-meta
