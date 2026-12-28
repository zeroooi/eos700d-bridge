#!/usr/bin/env bash

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIST_DIR="${DIST_DIR:-$ROOT/dist}"
PACKAGE_VERSION="$(node -p 'require(process.argv[1]).version' "$ROOT/package.json")"
PACKAGE_NAME="EOS700DBridge-v${PACKAGE_VERSION}-macos-arm64"
STAGING="$DIST_DIR/$PACKAGE_NAME"
ARCHIVE="$DIST_DIR/$PACKAGE_NAME.zip"
TEMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/eos700d-package.XXXXXX")"
NODE_VERSION="${NODE_VERSION:-}"
NODE_ARCHIVE="$TEMP_DIR/node.tar.xz"
NODE_EXTRACT="$TEMP_DIR/node"

cleanup() { rm -rf "$TEMP_DIR"; }
trap cleanup EXIT

if [ "$(uname -m)" != "arm64" ]; then
  echo "Release packaging requires an Apple Silicon macOS host (arm64)." >&2
  exit 1
fi
for TOOL in brew curl python3 rsync swiftc otool install_name_tool codesign ditto npm; do
  if ! command -v "$TOOL" >/dev/null 2>&1; then
    echo "Missing packaging tool: $TOOL" >&2
    exit 1
  fi
done

if [ -z "$NODE_VERSION" ]; then
  NODE_VERSION="$(python3 - <<'PY'
import json, urllib.request
releases = json.load(urllib.request.urlopen("https://nodejs.org/dist/index.json", timeout=20))
for release in releases:
    if release.get("lts") and release["version"].startswith("v22."):
        print(release["version"].removeprefix("v"))
        break
else:
    raise SystemExit("Could not find the current Node.js 22 LTS release")
PY
)"
fi

mkdir -p "$DIST_DIR"
rm -rf "$STAGING" "$ARCHIVE" "$ARCHIVE.sha256"
mkdir -p "$STAGING/bin" "$STAGING/third-party/node"

echo "Preparing $PACKAGE_NAME"
curl --fail --location --silent --show-error \
  "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-darwin-arm64.tar.xz" \
  --output "$NODE_ARCHIVE"
mkdir -p "$NODE_EXTRACT"
tar -xJf "$NODE_ARCHIVE" -C "$NODE_EXTRACT" --strip-components=1
cp "$NODE_EXTRACT/bin/node" "$STAGING/bin/node"
cp "$NODE_EXTRACT/LICENSE" "$STAGING/third-party/node/LICENSE"

rsync -a \
  --exclude '/.git/' \
  --exclude '/node_modules/' \
  --exclude '/.runtime/' \
  --exclude '/captures/' \
  --exclude '/dist/' \
  --exclude '/test/' \
  --exclude '/vendor/gphoto2/lib/deps/' \
  "$ROOT/" "$STAGING/"

npm ci --omit=dev --prefix "$STAGING"
swiftc -O "$STAGING/scripts/render-photo.swift" -o "$STAGING/bin/render-photo"
python3 "$STAGING/scripts/bundle-gphoto-dependencies.py" "$STAGING/vendor/gphoto2"

while IFS= read -r -d '' BINARY; do
  codesign --force --sign - --timestamp=none "$BINARY" >/dev/null 2>&1
done < <(find "$STAGING/vendor/gphoto2" -type f \( -name '*.dylib' -o -name '*.so' -o -name gphoto2 \) -print0)

cat > "$STAGING/EOS 700D Bridge.command" <<'COMMAND'
#!/bin/bash
cd "$(dirname "$0")"
exec ./start.sh
COMMAND
chmod +x "$STAGING/EOS 700D Bridge.command" "$STAGING/start.sh" \
  "$STAGING/bin/node" "$STAGING/bin/render-photo" "$STAGING/vendor/gphoto2/bin/gphoto2"

GPHOTO_ROOT="$STAGING/vendor/gphoto2"
GPHOTO_ENV=(
  "CAMLIBS=$GPHOTO_ROOT/lib/libgphoto2/2.5.34.1"
  "IOLIBS=$GPHOTO_ROOT/lib/libgphoto2_port/0.12.2"
  "DYLD_LIBRARY_PATH=$GPHOTO_ROOT/lib:$GPHOTO_ROOT/lib/deps"
)
env "${GPHOTO_ENV[@]}" "$GPHOTO_ROOT/bin/gphoto2" --version >/dev/null
env "${GPHOTO_ENV[@]}" "$GPHOTO_ROOT/bin/gphoto2" --auto-detect >/dev/null

while IFS= read -r -d '' BINARY; do
  if otool -L "$BINARY" | grep -q '/opt/homebrew/'; then
    echo "Unrelocated Homebrew reference remains in $BINARY" >&2
    exit 1
  fi
done < <(find "$STAGING/vendor/gphoto2" "$STAGING/bin" -type f \( -name '*.dylib' -o -name '*.so' -o -name 'gphoto2' -o -name 'node' -o -name 'render-photo' \) -print0)

{
  echo "Node.js $($STAGING/bin/node -v)"
  "$STAGING/vendor/gphoto2/bin/gphoto2" --version 2>&1 | head -n 1
  brew list --formula --versions | grep -E '^(gettext|libtool|libexif|libusb|jpeg-turbo) ' || true
} > "$STAGING/third-party/BUILD-VERSIONS.txt"

ditto -c -k --keepParent "$STAGING" "$ARCHIVE"
shasum -a 256 "$ARCHIVE" > "$ARCHIVE.sha256"
echo "Created $ARCHIVE"
cat "$ARCHIVE.sha256"
