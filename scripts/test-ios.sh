#!/bin/sh
# Generates the project, builds with warnings as errors, and runs the iOS tests.
# CI and the README both call this, so the documented command cannot rot.
# Signing stays on (ad hoc in the simulator): the keychain tests need it.
set -eu
cd "$(dirname "$0")/.."

[ -f Vohe/Services/BackendDefaults.swift ] ||
  cp Vohe/Services/BackendDefaults.swift.template Vohe/Services/BackendDefaults.swift

# From project.yml every time: a setting that lives only in the generated,
# gitignored project is lost on the next regeneration (4b57592).
xcodegen generate --quiet

# Any iPhone on an iOS 26+ runtime. Names and versions change with every Xcode.
SIMULATOR="${SIMULATOR:-$(xcrun simctl list devices available --json | python3 -c '
import json, re, sys
found = []
for runtime, devices in json.load(sys.stdin)["devices"].items():
    m = re.search(r"iOS-(\d+)-(\d+)$", runtime)
    if m and int(m[1]) >= 26:
        found += [((int(m[1]), int(m[2])), d["udid"]) for d in devices if d["name"].startswith("iPhone")]
print(max(found)[1] if found else "")')}"
[ -n "$SIMULATOR" ] || { echo "No iPhone simulator on iOS 26 or later. Run: xcodebuild -downloadPlatform iOS" >&2; exit 1; }

exec xcodebuild test -quiet -project Vohe.xcodeproj -scheme Vohe \
  -destination "platform=iOS Simulator,id=$SIMULATOR" \
  -derivedDataPath "${DERIVED_DATA:-build/dd}" \
  SWIFT_TREAT_WARNINGS_AS_ERRORS=YES
