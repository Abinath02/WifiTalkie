# WifiTalkie on an iPhone

There is no Mac in the team. A GitHub Mac builds the app (`.github/workflows/ios.yml`), and a Windows PC signs it with a free Apple ID and installs it.

## What works so far

The app opens, finds teammates on the Wi-Fi, links with them and chats. There is **no sound** yet (`ios-audio`), and files, black box, map files, SOS alarm, man-down and the phone console are missing too (`ios-features`). The exact list is `LATER_ON_IOS` in `src/services/__tests__/iosBridgeParity.test.ts`.

## 1. Get the app file

Every push to a branch named `ios-…` builds one. On GitHub: **Actions → iOS →** newest green run → **Artifacts → WifiTalkie-unsigned**. You must be signed in to GitHub. Unzip it: inside is `WifiTalkie-unsigned.ipa`. It is kept for 14 days.

## 2. Install it from Windows

You need an iPhone with iOS 16.4 or newer, a USB cable, and an Apple ID. A separate Apple ID for this is safer than your main one, because the signing tool is not made by Apple and asks for its password.

1. Install [Sideloadly](https://sideloadly.io). It needs iTunes and iCloud in the versions its download page links; uninstall the Microsoft Store versions first.
2. Connect the iPhone and tap **Trust** on it.
3. Drop the `.ipa` into Sideloadly, enter the Apple ID, press **Start**.
4. On the iPhone: **Settings → General → VPN & Device Management →** your Apple ID **→ Trust**.
5. On the iPhone: **Settings → Privacy & Security → Developer Mode → On**, then restart it. The entry appears only after the first install.

With a free Apple ID the app stops opening after **7 days**; install it again the same way (Sideloadly can also refresh it by itself). The team data on the phone stays if you do not delete the app.

## 3. First start

Allow **Local Network** when iOS asks, or the phone finds nobody. If you tapped no: **Settings → Privacy & Security → Local Network → WifiTalkie**. Allow the microphone too; the engine does not start without it.

Keep the app open while testing. Without the audio part, iOS stops it soon after it goes to the background.
