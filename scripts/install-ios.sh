#!/bin/sh
# Builds the app as it is in this folder and installs it on a paired iPhone.
# The phone must be unlocked, and on a cable or the same network.
# Another phone: DEVICE=<udid> scripts/install-ios.sh
set -eu
cd "$(dirname "$0")/.."

[ -f Vohe/Services/BackendDefaults.swift ] ||
  cp Vohe/Services/BackendDefaults.swift.template Vohe/Services/BackendDefaults.swift

xcodegen generate --quiet

if [ -z "${DEVICE:-}" ]; then
  LIST="$(mktemp)"
  trap 'rm -f "$LIST"' EXIT
  xcrun devicectl list devices --quiet --json-output "$LIST" >/dev/null
  DEVICE="$(python3 -c '
import json, sys
for d in json.load(open(sys.argv[1]))["result"]["devices"]:
    hw = d["hardwareProperties"]
    if (hw.get("deviceType"), hw.get("reality")) == ("iPhone", "physical") and d["connectionProperties"].get("pairingState") == "paired":
        print(hw["udid"])
        break' "$LIST")"
fi
[ -n "$DEVICE" ] || { echo "No paired iPhone. Connect it by cable, unlock it and tap Trust." >&2; exit 1; }

# Its own folder, so it never waits on a test run. Provisioning updates let
# Xcode renew the profile, which a free account needs every 7 days.
DERIVED_DATA="${DERIVED_DATA:-build/device}"
xcodebuild build -quiet -project Vohe.xcodeproj -scheme Vohe \
  -destination "platform=iOS,id=$DEVICE" \
  -derivedDataPath "$DERIVED_DATA" \
  -allowProvisioningUpdates

xcrun devicectl device install app --device "$DEVICE" \
  "$DERIVED_DATA/Build/Products/Debug-iphoneos/Vohe.app"
xcrun devicectl device process launch --device "$DEVICE" com.danilo.vohe
