#!/usr/bin/env bash
# Upload build/assets/ to the R2 bucket that functions/assets/[[path]].ts serves.
#
#   npm run assets:upload                 # every file
#   npm run assets:upload -- hostel-1    # one scene (plus index.json)
#
# Needs `npx wrangler login` once. The bucket name comes from wrangler.toml.
set -euo pipefail

cd "$(dirname "$0")/.."
BUCKET=$(sed -n 's/^bucket_name *= *"\(.*\)"/\1/p' wrangler.toml)
ROOT=build/assets

content_type() {
  case "$1" in
    *.json) echo "application/json" ;;
    *.mp4) echo "video/mp4" ;;
    *.png) echo "image/png" ;;
    *.jpg) echo "image/jpeg" ;;
    *.sog) echo "application/octet-stream" ;;
    *) echo "application/octet-stream" ;;
  esac
}

if [ $# -gt 0 ]; then
  files=("$ROOT/index.json")
  for id in "$@"; do
    while IFS= read -r f; do files+=("$f"); done < <(find -L "$ROOT/$id" -type f | sort)
  done
else
  mapfile -t files < <(find -L "$ROOT" -type f | sort)  # -L: scene files are links (pois.json, ...)
fi

for file in "${files[@]}"; do
  key=${file#"$ROOT/"}
  echo "→ $BUCKET/$key ($(du -h "$file" | cut -f1))"
  npx wrangler r2 object put "$BUCKET/$key" --file "$file" --content-type "$(content_type "$file")" --remote
done
