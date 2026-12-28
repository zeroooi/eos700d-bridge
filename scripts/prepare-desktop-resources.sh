#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ "$(uname -s)" = "Darwin" ]; then
  SOURCE="${GPHOTO2_DIST:-$ROOT/vendor/gphoto2}"
else
  SOURCE="${GPHOTO2_DIST:-}"
fi
if [ -z "$SOURCE" ] || [ ! -x "$SOURCE/bin/gphoto2" ] && [ ! -x "$SOURCE/bin/gphoto2.exe" ]; then
  echo "A native gphoto2 bundle is required for this target. Set GPHOTO2_DIST to a target-platform bundle." >&2
  exit 1
fi
TARGET="$ROOT/backend/dist/eos700d-native/vendor/gphoto2"
mkdir -p "$(dirname "$TARGET")"
rm -rf "$TARGET"
cp -R "$SOURCE" "$TARGET"
if [ "$(uname -s)" = "Darwin" ]; then
  python3 "$ROOT/scripts/bundle-gphoto-dependencies.py" "$TARGET"
  while IFS= read -r -d '' binary; do
    if otool -L "$binary" | grep -q '/opt/homebrew/'; then
      echo "Unbundled Homebrew dependency remains in $binary" >&2
      exit 1
    fi
  done < <(find "$TARGET" -type f \( -name '*.dylib' -o -name '*.so' -o -name gphoto2 \) -print0)
fi
