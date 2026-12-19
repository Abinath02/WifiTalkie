#!/usr/bin/env bash
# Installs an iPhone simulator build, starts it and fails when it does not stay running.
# Usage: ios-start.sh path/to/App.app bundle.id screenshot.png
set -euo pipefail
app="$1"
id="$2"
shot="$3"
device="$(xcrun simctl list devices available -j | python3 -c '
import json, sys
phones = [d["udid"] for r in json.load(sys.stdin)["devices"].values() for d in r if "iPhone" in d["name"]]
print(phones[-1])')"
xcrun simctl boot "$device"
xcrun simctl bootstatus "$device" >/dev/null
xcrun simctl install "$device" "$app"
started="$(date +%s)"
pid="$(xcrun simctl launch "$device" "$id" | awk '{print $NF}')"
sleep 45
xcrun simctl io "$device" screenshot "$shot" >/dev/null 2>&1 || true
if kill -0 "$pid" 2>/dev/null; then
  echo "The app still runs after 45 s."
  exit 0
fi
echo "error: the app ended by itself"
# JavaScript errors are in the system log, crashes in a report.
xcrun simctl spawn "$device" log show --start "@$started" --style compact \
  --predicate "processID == $pid AND messageType >= error" | tail -n 30 | sed 's/^/Error: /' || true
sleep 10
find "$HOME/Library/Logs/DiagnosticReports" -name "*.ips" -newermt "@$started" -exec head -c 6000 {} \; | sed 's/^/Error: /' || true
exit 1
