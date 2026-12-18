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

## Voice

The Team tab has a Voice card: pick a channel, press **Listen** to hear the team, and hold
**Hold to talk** (or the Space bar) to talk to the phones. Design notes: ADR-049.

Browsers only allow the microphone and the Opus codec on a secure page, so the hub also serves
the console over HTTPS on the next port (default `https://<ip>:7301/`; the QR code opens it).
It uses a self-signed certificate kept in the data folder: the browser warns once — check the
fingerprint printed in the terminal, continue, then enter the PIN. On the laptop itself
`http://localhost:7300/` works without the warning. Needs a recent Chrome or Edge (WebCodecs).

## Join the team (first run)

1. Admin phone: Settings > Team > **Invite a member**. Paste the invite text into the console
   and check that the fingerprint matches the admin phone.
2. Console: **Create join request**. On the admin phone, Settings > Team > **Add a member**:
   scan the QR or paste the text, then **Create welcome code**.
3. Paste the welcome code into the console and tap **Join team**.

The hub's keys and chat are kept in the data folder (`%LOCALAPPDATA%\WifiTalkieHub`, or
`~/.wifitalkie-hub`). `secrets.json` there holds the hub's device key: treat the folder like a
phone. Delete the folder to remove the hub, and remove it from the team on the admin phone.

## Bridge two sites over the internet

Two teams on two Wi-Fi networks (two buildings, two towns) can work as one: run a hub at each
site and link the hubs. Chat, SOS, pins and push-to-talk then reach both sites, and each console
shows who is online at the other site. Design notes: ADR-050.

1. Both hubs join the same team (see below).
2. One hub must be reachable from the other: either forward its **TCP** team-link port (default 50015) on the router to the laptop, or put both laptops on a VPN such as Tailscale. Only that
   one TCP port is needed; voice travels inside the link.
3. The reachable hub prints a **Bridge code** (`<peerId>@<ip>:<port>`). Replace the IP with its
   public address or VPN name (or start it with `--public-host NAME` to print that directly).
4. Start the other hub with `npm run hub -- --bridge CODE`. It dials and keeps redialling every
   5 s if the link drops.

The link uses the same team-certificate handshake and encryption as the phones, so a stranger
who finds the open port cannot join. Phones need no update. Not carried yet: live map positions
and file contents (a file's chat entry arrives; its contents do not).

## Tests

`npx jest hub` runs the hub suites. `npm run typecheck` checks the app and the hub.
