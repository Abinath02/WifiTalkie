# WifiTalkie on an iPhone

There is no Mac in the team. A GitHub Mac builds the app (`.github/workflows/ios.yml`), and a Windows PC signs it with a free Apple ID and installs it.

## What works so far

Written: everything the Android app does, except its Wi-Fi lock and battery settings, which iOS does not have (`ANDROID_ONLY` in `src/services/__tests__/iosBridgeParity.test.ts`). **None of it has run on an iPhone yet**; it compiles, and the parts that need no phone are tested.

## 1. Get the app file

Every push to a branch named `ios-…` builds one. On GitHub: **Actions → iOS →** newest green run → **Artifacts → WifiTalkie-unsigned**. You must be signed in to GitHub. Unzip it: inside is `WifiTalkie-unsigned.ipa`. It is kept for 14 days.

## 2. Install it from Windows

You need an iPhone with iOS 16.4 or newer, a USB cable, and an Apple ID. A separate Apple ID for this is safer than your main one, because the signing tool is not made by Apple and asks for its password.

1. Install [Sideloadly](https://sideloadly.io). It needs iTunes and iCloud in the versions its download page links; uninstall the Microsoft Store versions first.
2. Connect the iPhone and tap **Trust** on it.
3. Drop the `.ipa` into Sideloadly, enter the Apple ID, press **Start**.
4. On the iPhone: **Settings → General → VPN & Device Management →** your Apple ID **→ Trust**.
5. On the iPhone: **Settings → Privacy & Security → Developer Mode → On**, then restart it. The entry appears only after the first install.

With a free Apple ID the app stops opening after **7 days**; install it again the same way (Sideloadly can also refresh it by itself). Installing over the old app keeps everything.

## 3. First start

Allow **Local Network** when iOS asks, or the phone finds nobody. If you tapped no: **Settings → Privacy & Security → Local Network → WifiTalkie**. Allow the microphone too; the engine does not start without it. Allow notifications, or SOS alarms and messages stay silent while the app is in the background.

## 4. What to expect

- **In the background** the app should stay reachable while it is online, because it keeps the speaker running silently. That costs some battery; tap Stop when you are done. Swiping the app away ends it: then no SOS and no alarm reaches the phone, and nothing says so. Android stays online (ADR-072).
- **After a phone call** sound should come back by itself. If it does not, open the app once.
- **The orange dot** (microphone in use) is lit only while you talk, or all the time with hands-free talk on.
- **Bluetooth**: you hear teammates in the headphones, but they hear you through the iPhone's own microphone.
- **SOS and man-down**: the siren should sound even with the silent switch on, but only while WifiTalkie is online. When it is not, you get a normal notification, which the silent switch mutes. Man-down also works only while online.
- **Web console**: the browser must be on the same Wi-Fi. It warns about the certificate the first time, as with an Android phone.
- **Signal strength** is not shown; iOS keeps it from apps.
- **Recorded talks, files and map files** stay out of iCloud backups. Deleting the app deletes them.
- **If you delete the app**, messages and files are gone, but iOS keeps the team keys. After a new install the phone is still in the team. Connect to a teammate once before you write in the chat.
- There is no Battery saver switch; it controls a Wi-Fi setting only Android has.
