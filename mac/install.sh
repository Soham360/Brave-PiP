#!/bin/bash
set -euo pipefail

extension_id=${1:-}
if [[ ! "$extension_id" =~ ^[a-p]{32}$ ]]; then
  echo "Usage: $0 <32-character extension ID from brave://extensions>" >&2
  exit 2
fi

script_dir="$(cd "$(dirname "$0")" && pwd)"
app="$HOME/Applications/Brave Space PiP.app"
host_dir="$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
staging="$(mktemp -d)"
trap 'rm -rf "$staging"' EXIT
bundle="$staging/Brave Space PiP.app"
mkdir -p "$bundle/Contents/MacOS"
MACOSX_DEPLOYMENT_TARGET=13.0 xcrun swiftc -O "$script_dir/Player.swift" -o "$bundle/Contents/MacOS/SpacePiP"
cp "$script_dir/Info.plist" "$bundle/Contents/Info.plist"
codesign --force --sign - "$bundle"
mkdir -p "$HOME/Applications" "$host_dir"
ditto "$bundle" "$app"
/usr/bin/python3 - "$host_dir" "$app" "$extension_id" <<'PY'
import json
import pathlib
import sys

host_dir, app, extension_id = sys.argv[1:]
name = "com.bravespacepip.player"
manifest = pathlib.Path(host_dir, name + ".json")
manifest.write_text(json.dumps({
    "name": name,
    "description": "Brave Space PiP local player",
    "type": "stdio",
    "path": str(pathlib.Path(app, "Contents/MacOS/SpacePiP")),
    "allowed_origins": [f"chrome-extension://{extension_id}/"],
}, indent=2) + "\n")
print(f"Registered {manifest}")
PY
