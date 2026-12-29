#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

version="$(node -p 'require("./package.json").version')"
output="$(cd "${1:-release-build}" && pwd)"
app="$output/mac-arm64/EOS 700D Bridge.app"
resources="$app/Contents/Resources"
plist="$app/Contents/Info.plist"
test "$(plutil -extract CFBundleIdentifier raw "$plist")" = com.zeroooi.eos700dbridge
test "$(plutil -extract CFBundleShortVersionString raw "$plist")" = "$version"
test -s "$resources/app.asar"
codesign --verify --deep --strict "$app"

# Exercise the two embedded executables without probing a USB device.
gphoto="$resources/vendor/gphoto2"
CAMLIBS="$gphoto/lib/libgphoto2/2.5.34.1" IOLIBS="$gphoto/lib/libgphoto2_port/0.12.2" \
  "$gphoto/bin/gphoto2" --list-cameras | grep -F 'Canon EOS 700D'
python3 scripts/smoke-backend-bundle.py "$resources/backend/dist/eos700d-backend/eos700d-backend"

source_base="$output/EOS 700D Bridge-$version-arm64"
hdiutil verify "$source_base.dmg"
unzip -tq "$source_base-mac.zip"
mkdir -p "$output/artifacts"
base="EOS700DBridge-v$version-macos-arm64"
cp "$source_base.dmg" "$output/artifacts/$base.dmg"
cp "$source_base-mac.zip" "$output/artifacts/$base.zip"
cd "$output/artifacts"
for file in "$base.dmg" "$base.zip"; do
  shasum -a 256 "$file" > "$file.sha256"
  shasum -a 256 -c "$file.sha256"
done
