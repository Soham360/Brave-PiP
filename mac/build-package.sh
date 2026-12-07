#!/bin/bash
set -euo pipefail

extension_id=${1:-}
output=${2:-}
if [[ ! "$extension_id" =~ ^[a-p]{32}$ || "$output" != *.pkg ]]; then
  echo "Usage: $0 <Chrome Web Store item ID> <output.pkg>" >&2
  exit 2
fi

app_identity=${PIP_APP_SIGNING_IDENTITY:-}
installer_identity=${PIP_INSTALLER_SIGNING_IDENTITY:-}
if [[ -n "$app_identity" && -z "$installer_identity" ||
      -z "$app_identity" && -n "$installer_identity" ]]; then
  echo "Provide both Developer ID signing identities or neither for local testing." >&2
  exit 2
fi

script_dir="$(cd "$(dirname "$0")" && pwd)"
version=$(/usr/bin/plutil -extract version raw -o - "$script_dir/../extension/manifest.json")
staging="$(mktemp -d)"
trap 'rm -rf "$staging"' EXIT
root="$staging/payload"
app="Applications/Brave Space PiP.app"
bundle="$root/$app"
host_dir="$root/Library/Google/Chrome/NativeMessagingHosts"
mkdir -p "$bundle/Contents/MacOS" "$host_dir"

# Build the helper on the release machine so users do not need Xcode.
for architecture in arm64 x86_64; do
  xcrun swiftc -module-cache-path "$staging/module-cache" -O -target "$architecture-apple-macosx13.0" "$script_dir/Player.swift" -o "$staging/$architecture"
done
xcrun lipo -create "$staging/arm64" "$staging/x86_64" -output "$bundle/Contents/MacOS/SpacePiP"
cp "$script_dir/Info.plist" "$bundle/Contents/Info.plist"
plutil -replace CFBundleShortVersionString -string "$version" "$bundle/Contents/Info.plist"
plutil -replace CFBundleVersion -string "$version" "$bundle/Contents/Info.plist"

# The browser only starts this helper for the exact store item that owns it.
cat > "$host_dir/com.bravespacepip.player.json" <<JSON
{
  "name": "com.bravespacepip.player",
  "description": "Brave Space PiP local player",
  "type": "stdio",
  "path": "/$app/Contents/MacOS/SpacePiP",
  "allowed_origins": ["chrome-extension://$extension_id/"]
}
JSON

pkg_args=(--root "$root" --install-location / --identifier com.bravespacepip.installer --version "$version")
pkgbuild --analyze --root "$root" "$staging/components.plist"
plutil -replace 0.BundleIsRelocatable -bool NO "$staging/components.plist"
pkg_args+=(--component-plist "$staging/components.plist")
if [[ -n "$app_identity" ]]; then
  codesign --force --options runtime --timestamp --sign "$app_identity" "$bundle"
  pkg_args+=(--sign "$installer_identity")
else
  echo "Building a test package. Sign and notarize the public release." >&2
  codesign --force --sign - "$bundle"
fi
codesign --verify --strict "$bundle"
pkgbuild "${pkg_args[@]}" "$output"
