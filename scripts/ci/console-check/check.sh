#!/usr/bin/env bash
# Runs main.swift in an iPhone simulator and opens its page from the Mac with curl.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
core="$here/../../../modules/wt-engine/ios/WtEngineCore/Sources/WtEngineCore"
out="$(mktemp -d)"
port=47499
cat > "$out/entitlements.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>application-identifier</key><string>FAKETEAM.wt.console-check</string>
<key>keychain-access-groups</key><array><string>FAKETEAM.wt.console-check</string></array>
</dict></plist>
PLIST
# Simulator programs carry their entitlements in this section; without them there is no keychain.
find "$core" -name '*.swift' -print0 | xargs -0 xcrun --sdk iphonesimulator swiftc \
  -target arm64-apple-ios16.4-simulator -module-name ConsoleCheck -o "$out/check" "$here/main.swift" \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __entitlements -Xlinker "$out/entitlements.plist"
device="$(xcrun simctl list devices available | grep -E '^ +iPhone' | grep -oE '[0-9A-F-]{36}' | tail -n 1)"
xcrun simctl boot "$device"
xcrun simctl bootstatus "$device" >/dev/null
xcrun simctl spawn "$device" "$out/check" "$port" "$out/cert.der" > "$out/log" 2>&1 &
for _ in $(seq 1 30); do
  grep -qE 'listening|error:' "$out/log" && break
  sleep 1
done
cat "$out/log"
grep -q listening "$out/log"
openssl x509 -inform der -in "$out/cert.der" -out "$out/cert.pem"
page="$(curl -sS --max-time 10 --cacert "$out/cert.pem" "https://127.0.0.1:$port/")"
echo "$page"
test "$page" = "console over https"
kill %1 || true
