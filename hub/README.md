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
`--tcp 50015` / `--udp 50005` (team link and floor ports), `--data DIR`, `--verbose`,
`--bridge CODE` and `--public-host NAME` (see below), `--keep-files 30` (see Photos and files).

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

## Photos and files

The chat shows the photos of the team; a click makes one large, **Save** keeps it. Other files are
links to save. To send one, press the paperclip, drop a file on the chat, or paste a picture; what
you type goes with it. Up to 10 MB. Design notes: ADR-069.

- A photo is made smaller, and the place and camera data in it are left out. A file, or a picture
  that the browser cannot read (often HEIC), is sent **unchanged**, with everything stored in it.
- The hub keeps files in `files` in its data folder and hands them to teammates who missed them,
  also at a bridged site. They are not encrypted there.
- Files from teammates are deleted after 90 days. `--keep-files 7`, `30`, `90` or `0` (always)
  changes that. Files up to 3 MB come by themselves; larger or older ones wait for **Get it**.

## Site board

The **Site** tab (below the other parts on a wide screen) shows hurt people, open dangers, jobs, supplies, who
is out, the headcount and the site info, as on the phones. A yellow bar on every tab names who is
hurt, needs help, is not back or has not checked in, which urgent job nobody does, and what has run out. Cards for hurt
people are written on the phones; the laptop shows the handover text for the ambulance. Design notes:
ADR-066, ADR-067, ADR-070, ADR-071, ADR-074.

- **Everybody out** (press twice) sounds an alarm on every phone in reach until its person answers.
  Anyone with the PIN can press it. The bar turns red and names who is not out yet, and where that
  person went. The laptop itself makes no sound.
- Anyone with the PIN can report a danger, ask for something, or write down what is left of the
  supplies. Choosing a person for a job, closing
  the jobs of others, roll calls, "Is back", closing the dangers of others,
  closing a card of a hurt person and the shift report need a hub that is an admin or supervisor in the team.
- When the team checks in regularly, press **I am at the hub, OK**, or **Nobody at the hub** when the
  laptop runs alone. Otherwise the phones show the hub as late.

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

A site without a laptop can use a phone instead: on that phone, Settings > **Hub bridge**, paste
the reachable hub's bridge code and tap **Link** (ADR-052). The phone dials the hub over mobile
data if the site Wi-Fi has no internet; keep it charging. The same phone can also serve this web
console: Settings > **Web console** > **Serve console** shows the `https://<phone-ip>:7401/` address
and the PIN (ADR-053). Voice works there too, with the phone's identity.

The link uses the same team-certificate handshake and encryption as the phones, so a stranger
who finds the open port cannot join. Phones need no update. Files cross too, because each hub
keeps them. Not carried yet: live map positions.

## Open the console from outside the site

To use the console from another site or a phone on mobile data, start the hub with
`--public-host NAME`, where NAME is the hub's public address, a dynamic-DNS name, or its VPN
name (for example a Tailscale `laptop.tailnet.ts.net` name). Then:

- Forward only the **HTTPS** console port (default 7301) on the router, never the HTTP one. A
  PIN typed on the HTTP port from outside the LAN is refused.
- The PIN has 8 digits in this mode. The certificate names NAME, but it is still the hub's own
  certificate: compare the fingerprint printed in the terminal before continuing.
- Wrong PINs are limited: 5 a minute per address, and every 10 wrong PINs lock the login for
  everyone for 1 minute, doubling up to 1 hour. The laptop itself (`http://localhost:7300/`) is
  never locked out. The terminal shows each wrong PIN and login with its address.

Design notes: ADR-051.

## Tests

`npx jest hub` runs the hub suites. `npm run typecheck` checks the app and the hub.
