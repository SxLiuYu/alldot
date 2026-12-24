#!/bin/zsh
# Build Stardive, install it on the connected iPhone, start a session and send the app to the
# background, ready for tools/try_task.py. Needs the runner started and both port forwards:
#   iproxy -s 127.0.0.1 -u "$STARDIVE_DEVICE" 8200:8200 8201:8201
# Use the iPhone's hardware UDID for both iproxy and xcodebuild.
# STARDIVE_SPEECH=off starts a test session that recognises no
# speech, so instructions come only from try_task.py and room noise cannot interrupt them.
set -e
cd "$(dirname "$0")/.."
DEVICE="${STARDIVE_DEVICE:?set STARDIVE_DEVICE to your iPhone's UDID (xcrun devicectl list devices --hide-default-columns --columns Name UDID)}"
xcodegen generate >/dev/null
xcodebuild -project Stardive.xcodeproj -scheme Stardive -destination "id=$DEVICE" -derivedDataPath build -allowProvisioningUpdates -allowProvisioningDeviceRegistration build > /tmp/stardive_build.log 2>&1 || { grep -E 'error:' /tmp/stardive_build.log | sort -u | head -20; exit 1; }
APP=build/Build/Products/Debug-iphoneos/Stardive.app
xcrun devicectl device install app --device "$DEVICE" "$APP" >/dev/null
xcrun devicectl device process launch --terminate-existing --device "$DEVICE" "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP/Info.plist")" >/dev/null
sleep 3
START=/start
[ "${STARDIVE_SPEECH:-on}" = "off" ] && START=/start-without-speech
curl -s -m 100 -X POST "http://127.0.0.1:8201$START" | python3 -I -c "import sys,json; d=json.load(sys.stdin); print({k: d.get(k) for k in ('running','label','problem','model','speech')})"
python3 - <<'PY'
import sys, time
sys.path.insert(0, "vendor/iCTRL/Scripts")
import ictrl_rpc as rpc
rpc.call("127.0.0.1:8200", "home", {}, timeout=15.0)
time.sleep(1.5)
PY
