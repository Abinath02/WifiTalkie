# WifiTalkie hub

A laptop (or any machine with Node.js 24) that joins your team like a phone does and shows a
web console: who is online or talking, channel chat, SOS alerts and the team map.
Design notes: ADR-048 in `docs/DECISIONS.md`.

## Run

Connect the laptop to the same Wi-Fi as the phones, then from the repo root:

```
npm run hub
```

Options: `--ip 192.168.1.20` (pick the network card), `--web 7300` (console port),
`--tcp 50015` / `--udp 50005` (team link and floor ports), `--data DIR`, `--verbose`.

The terminal prints the console URL, a QR code of it and a 6-digit PIN. Open the URL in a
browser on the laptop or on a phone on the same Wi-Fi and enter the PIN. A new PIN is made
each time the hub starts.

Windows asks once whether Node.js may use the network: allow **private** networks (and public,
if the team Wi-Fi is a phone hotspot).

## Join the team (first run)

1. Admin phone: Settings > Team > **Invite a member**. Paste the invite text into the console
   and check that the fingerprint matches the admin phone.
2. Console: **Create join request**. On the admin phone, Settings > Team > **Add a member**:
   scan the QR or paste the text, then **Create welcome code**.
3. Paste the welcome code into the console and tap **Join team**.

The hub's keys and chat are kept in the data folder (`%LOCALAPPDATA%\WifiTalkieHub`, or
`~/.wifitalkie-hub`). `secrets.json` there holds the hub's device key: treat the folder like a
phone. Delete the folder to remove the hub, and remove it from the team on the admin phone.

## Tests

`npx jest hub` runs the hub suites. `npm run typecheck` checks the app and the hub.
