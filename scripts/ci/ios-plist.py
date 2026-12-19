"""Checks the settings file of the built iPhone app. Usage: ios-plist.py path/to/Info.plist

iOS ends the app at once when it uses something this file has no reason text for, and only a
phone would show that.
"""
import plistlib
import sys

with open(sys.argv[1], "rb") as f:
    info = plistlib.load(f)

errors = []
reasons = {k: v for k, v in info.items() if k.startswith("NS") and k.endswith("UsageDescription")}
for name in ("Camera", "Microphone", "LocalNetwork", "LocationWhenInUse", "PhotoLibrary"):
    if not str(reasons.pop(f"NS{name}UsageDescription", "")).startswith("WifiTalkie "):
        errors.append(f"no reason text of our own for {name}")
if reasons:
    errors.append(f"asks for more than the app uses: {sorted(reasons)}")
if "audio" not in info.get("UIBackgroundModes", []):
    errors.append("no background audio")
if "_wifitalkie._tcp" not in info.get("NSBonjourServices", []):
    errors.append("teammates cannot be found: no Bonjour service")
if info.get("NSAppTransportSecurity", {}).get("NSAllowsArbitraryLoads"):
    errors.append("plain http is allowed everywhere")

for e in errors:
    print(f"error: {e}")
sys.exit(1 if errors else 0)
