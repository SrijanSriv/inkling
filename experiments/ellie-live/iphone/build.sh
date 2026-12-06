#!/bin/sh
# Builds the Voice app for the phone with the Pi's address from ../.env.live (gitignored), so the address stays out
# of git. Usage: ./build.sh, then install build/Build/Products/Release-iphoneos/Voice.app by name.
set -e
cd "$(dirname "$0")"
url=$(grep -E '^ELLIE_LIVE_PI_URL=' ../.env.live | cut -d= -f2-)
[ -n "$url" ] || { echo "ELLIE_LIVE_PI_URL is not set in ../.env.live" >&2; exit 1; }
xcodegen generate >/dev/null
xcodebuild -project EllieBench.xcodeproj -scheme Voice -configuration Release -destination id=00008120-001249483438A01E \
  -derivedDataPath build DEVELOPMENT_TEAM=9QHLUZXVN4 -allowProvisioningUpdates ELLIE_DEFAULT_URL="$url" build 2>&1 \
  | grep -E "error:|BUILD (SUCCEEDED|FAILED)"
