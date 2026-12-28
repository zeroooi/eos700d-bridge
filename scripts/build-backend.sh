#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
if [ -x "$ROOT/backend/.venv/bin/python" ]; then
  PYTHON="$ROOT/backend/.venv/bin/python"
elif [ -x "$ROOT/backend/.venv/Scripts/python.exe" ]; then
  PYTHON="$ROOT/backend/.venv/Scripts/python.exe"
else
  PYTHON="${PYTHON:-python3}"
fi
if ! "$PYTHON" -m PyInstaller --version >/dev/null 2>&1; then
  echo "PyInstaller is required. Install with: python3 -m pip install -r backend/requirements-dev.txt pyinstaller" >&2
  exit 1
fi
"$PYTHON" -m PyInstaller \
  --noconfirm --clean --onedir \
  --name eos700d-backend \
  --distpath "$ROOT/backend/dist" \
  --workpath "$ROOT/backend/build" \
  --specpath "$ROOT/backend/build" \
  --paths "$ROOT" \
  "$ROOT/backend/launcher.py"

"$PYTHON" "$ROOT/scripts/smoke-backend-bundle.py"
