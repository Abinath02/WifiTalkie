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

# A file of 3 MB goes to the console and comes back the same, but only after the login.
site="https://127.0.0.1:$port"
ask() { curl -sS --max-time 20 --cacert "$out/cert.pem" -b "$out/cookies" -c "$out/cookies" "$@"; }
{ printf '\377\330\377'; head -c 3000000 /dev/urandom; } > "$out/photo"
test "$(ask -o /dev/null -w '%{http_code}' "$site/api/file?hash=$(printf '0%.0s' $(seq 64))")" = 401
ask -H 'Content-Type: application/json' -d '{"pin":"000000"}' "$site/api/login"
sent="$(ask -H 'Expect:' -H 'X-File-Meta: bWV0YQ' --data-binary "@$out/photo" "$site/api/file")"
echo "$sent"
hash="$(shasum -a 256 "$out/photo" | cut -c1-64)"
test "$sent" = "{\"hash\":\"$hash\",\"size\":3000003,\"meta\":\"bWV0YQ\"}"
test "$(ask -o "$out/back" -w '%{content_type}' "$site/api/file?hash=$hash")" = image/jpeg
cmp "$out/photo" "$out/back"
echo "file over https"
kill %1 || true
