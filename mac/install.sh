#!/bin/bash
set -euo pipefail

extension_id=${1:-}
if [[ ! "$extension_id" =~ ^[a-p]{32}$ ]]; then
  echo "Usage: $0 <32-character extension ID from brave://extensions>" >&2
  exit 2
fi

script_dir="$(cd "$(dirname "$0")" && pwd)"
app="$HOME/Applications/Brave Space PiP.app"
host_dir="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
staging="$(mktemp -d)"
trap 'rm -rf "$staging"' EXIT
bundle="$staging/Brave Space PiP.app"
mkdir -p "$bundle/Contents/MacOS"
MACOSX_DEPLOYMENT_TARGET=13.0 xcrun swiftc -O "$script_dir/Player.swift" -o "$bundle/Contents/MacOS/SpacePiP"
cp "$script_dir/Info.plist" "$bundle/Contents/Info.plist"
codesign --force --sign - "$bundle"
mkdir -p "$HOME/Applications" "$host_dir"
if [[ -e "$app" || -L "$app" ]]; then
  if [[ -L "$app" ]] ||
     [[ "$(plutil -extract CFBundleIdentifier raw -o - "$app/Contents/Info.plist" 2>/dev/null)" != "com.bravespacepip.player" ]]; then
    echo "Refusing to replace an unrelated app at $app" >&2
    exit 1
  fi
fi
ditto "$bundle" "$app"
/usr/bin/python3 - "$host_dir" "$app" "$extension_id" <<'PY'
import json
import pathlib
import sys
import tempfile

host_dir, app, extension_id = sys.argv[1:]
name = "com.bravespacepip.player"
manifest = pathlib.Path(host_dir, name + ".json")
registration = {
    "name": name,
    "description": "Brave Space PiP local player",
    "type": "stdio",
    "path": str(pathlib.Path(app, "Contents/MacOS/SpacePiP")),
    "allowed_origins": [f"chrome-extension://{extension_id}/"],
}
with tempfile.NamedTemporaryFile(mode="w", dir=manifest.parent, delete=False) as temp:
    staged = pathlib.Path(temp.name)
    json.dump(registration, temp, indent=2)
    temp.write("\n")
try:
    staged.replace(manifest)
finally:
    staged.unlink(missing_ok=True)
print(f"Registered {manifest}")
PY
