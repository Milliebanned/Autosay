#!/usr/bin/env bash
# Installs Autosay: a Python venv with faster-whisper + the After Effects ScriptUI panel.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="$HOME/Library/Application Support/AutoCaptions"
AE_PREFS="$HOME/Library/Preferences/Adobe/After Effects"

PY="${PYTHON:-$(command -v python3 || true)}"
if [[ -z "$PY" ]]; then
  echo "python3 not found. Install Python 3.9+ from https://www.python.org/downloads/" >&2
  exit 1
fi

echo "==> Creating venv in $APP_DIR"
mkdir -p "$APP_DIR"
"$PY" -m venv "$APP_DIR/venv"
"$APP_DIR/venv/bin/pip" install -q --upgrade pip
"$APP_DIR/venv/bin/pip" install -q -r "$HERE/requirements.txt"
cp "$HERE/transcribe.py" "$APP_DIR/transcribe.py"

echo "==> Installing panel"
installed=0
for ver in "$AE_PREFS"/*/; do
  ls "$ver" | grep -q "Prefs" || continue
  dest="${ver}Scripts/ScriptUI Panels"
  mkdir -p "$dest"
  cp "$HERE/AutoCaptions.jsx" "$dest/"
  echo "    -> $dest"
  installed=1
done
if [[ $installed -eq 0 ]]; then
  echo "    No After Effects preferences folder found. Launch AE once, then re-run this script," >&2
  echo "    or copy AutoCaptions.jsx into AE's Scripts/ScriptUI Panels folder manually." >&2
fi

echo "==> Done. Restart After Effects and open Window > AutoCaptions.jsx"
