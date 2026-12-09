# WifiTalkie Native Engine Network Core Specification (`engine.core.net`, Step 5c-1)

This document defines the pure-Kotlin network core (`modules/wt-engine/android/.../engine/core/net`) that sits between Android OS sockets/NSD (step 5c-2) and the already-verified protocol, floor-control, packet-AEAD, and session-record cores (`engine.core.{protocol,floor,crypto,session}`).

All code in `engine.core.net` is **pure Kotlin/JVM**: zero `android.*` imports, zero `java.net.*` sockets, zero threads/coroutines/timers, and zero calls to `System.currentTimeMillis()` or `Math.random()`. Time, randomness, UDP output, and outbound events/audio effects are injected through plain interfaces.

---

## 1. Layering & Ports

```
+-------------------------------------------------------------------+
| JS Layer (React Native / Hermes)                                  |
|  - Identity keys, Ed25519/X25519 SIGMA handshake, SyncSession     |
|  - Pushes local identity, room keys, discovery & link commands    |
+---------------------------------+---------------------------------+
                                  | Typed Bridge (WtEngineModule, 5c-2)
+---------------------------------v---------------------------------+
| Android OS Adapter Layer (engine.android, Step 5c-2)              |
|  - EngineService + HandlerThread + LockManager                    |
|  - NsdManager (mDNS) + DatagramSocket (UDP) + TCP Socket/Server   |
|  - Calls EngineCore on the single engine HandlerThread            |
+---------------------------------+---------------------------------+
                                  | Injected Interfaces:
                                  |   UdpOut, EngineClock,
                                  |   EngineRandom, EngineSink
+---------------------------------v---------------------------------+
| Pure Network Core (engine.core.net, Step 5c-1)                    |
|  - DiscoveryRecord (TXT codec + WT1/disc team tag)                |
|  - PeerTable (cap 64, collision flag, TTL expiry, addr mismatch)  |
|  - FrameAssembler (phase-aware TCP framing, header-first cap)     |
|  - EngineCore (PacketCrypto + FloorReducer/room + fan-out)        |
+-------------------------------------------------------------------+
```

Default ports from `ProtocolConstants` (`docs/PROTOCOL.md`):

| Transport | Constant                                 | Default Port | Traffic                                                                                    |
| :-------- | :--------------------------------------- | -----------: | :----------------------------------------------------------------------------------------- |
| UDP       | `ProtocolConstants.UDP_VOICE_FLOOR_PORT` |      `50005` | Room-key AEAD `VOICE` (`type=1`) and `FLOOR` (`type=2`) datagrams                          |
| TCP       | `ProtocolConstants.TCP_CONTROL_PORT`     |      `50015` | Peer-to-peer session channel (`HS1`/`HS2`/`HS3`/`RECORD`) for sync, chat, and future files |

---

## 2. Discovery Record (`DiscoveryRecord`)

Devices advertise and discover peers on the local Wi-Fi subnet via Android NSD (mDNS / DNS-SD):

- **Service type**: `"_wifitalkie._tcp"`
- **Instance name**: `"wt-" + 6 lowercase hex chars` (3 random bytes from `EngineRandom`, e.g. `wt-a3f09c`).
- **Team tag (`tag`)**: First **8 bytes** of `SHA-256("WT1/disc" || teamId)` encoded as **16 lowercase hex chars** (`teamId` is 32 bytes, `SHA-256(rootPub)`).
  - **Why `tag` exists**: A receiver checks `tag` before opening a TCP connection. Foreign-team devices are ignored immediately without sending `HS1` (which carries cleartext `teamId`) and without triggering a responder's `HS2` (which carries a cleartext member certificate).
- **TXT Record Attributes** (`Map<String, ByteArray>` in Android `NsdServiceInfo.getAttributes()`):

| Key   | Format                 | Validation Rules                                                                                                             |
| :---- | :--------------------- | :--------------------------------------------------------------------------------------------------------------------------- |
| `v`   | ASCII decimal          | Must equal `"1"`                                                                                                             |
| `pid` | 64 lowercase hex chars | Claimed full 32-byte `peerId` (`SHA-256(signingPub)`). Unauthenticated until verified by SIGMA handshake (`expectedPeerId`). |
| `udp` | ASCII decimal          | Integer in `1..65535` (UDP voice/floor port)                                                                                 |
| `tcp` | ASCII decimal          | Integer in `1..65535` (TCP control port)                                                                                     |
| `tag` | 16 lowercase hex chars | 8-byte discovery team tag `SHA-256("WT1/disc" \|\| teamId)[0..7]`                                                            |

- **Codec safety**:
  - `decode(attributes)` **never throws** on hostile or malformed maps.
  - Rejects unknown keys, missing required keys, case-colliding duplicate keys (e.g. `PID` alongside `pid`), uppercase/invalid hex, leading-zero or out-of-range ports (`< 1` or `> 65535`), wrong version, null/empty values, or total serialized DNS TXT size exceeding **1,300 bytes** (`sum(1 + key.utf8Len + 1 + value.size) <= 1300`).
  - Returns a typed sealed `DiscoveryDecodeResult.Ok(record) | Err(reason)`.

---

## 3. Peer Table (`PeerTable`)

Tracks discovered peers for the local team (`localTeamTag`):

- **Primary key**: Full claimed `peerId` (32 bytes / 64 lowercase hex). Foreign-team records (`record.teamTag != localTeamTag`) and our own `peerId` are ignored.
- **Derived `shortId`**: `peerId[0..7]` (8 bytes / 16 lowercase hex).
- **`shortId` collision handling**: If two distinct `peerId`s share the same 8-byte `shortId`, **both** entries are kept in `PeerTable` and both are flagged `shortIdCollision = true` (surfaced in peer snapshots and collision count/logging). Outbound UDP fan-out iterates peers by `(ip, udpPort)`, so fan-out is unaffected by `shortId` collisions.
- **Expiry**: Each peer stores `lastSeenMs` from the injected `EngineClock`. `pruneExpired(nowMs)` removes entries with `nowMs - lastSeenMs >= peerTtlMs` (default `30_000 ms`, boundary inclusive). Live fan-out also excludes expired peers.
- **Cap (`MAX_PEERS = 64`) & Eviction**:
  1. Updating an existing `peerId` refreshes `(ip, udpPort, tcpPort, lastSeenMs)` in place while **preserving** its `authenticated` flag.
  2. When inserting a new `peerId` at capacity (`size == 64`):
     - First prune expired peers at `nowMs`.
     - If still full, evict the **least recently seen** peer with `authenticated == false` (tie-break: oldest insertion / lexicographically smallest `peerId` for determinism).
     - If all 64 peers are `authenticated == true`, reject the newcomer (`PeerUpsertResult.RejectedTableFull`) and leave existing authenticated peers untouched.
- **Authentication flag**: Starts `false` on discovery. JS sets `markAuthenticated(peerId, true)` only after the SIGMA handshake proves possession of `peerId`. The flag survives subsequent discovery refreshes.
- **Discovery-only address authority**: UDP packets **never** insert or update IP/port entries in `PeerTable`. When an authenticated UDP packet arrives from `(srcIp, srcPort)`, `EngineCore` checks whether any peer with matching `senderShortId` currently holds `(srcIp, srcPort)`; if not, it increments `addressMismatches` in stats and still processes the authenticated packet without mutating `PeerTable`.

---

## 4. Unicast Fan-Out & Bandwidth Math

- **Unicast only**: Every outbound `FLOOR` and `VOICE` datagram is sent individually via `UdpOut.send(peer.ip, peer.udpPort, bytes)` to every live (non-expired, same-team-tag) peer in `PeerTable`.
- **Never broadcast or multicast**: `255.255.255.255` is frequently dropped by Android/Wi-Fi routers, and Wi-Fi AP multicast runs at the lowest basic PHY rate (often 1–6 Mbps) with no 802.11 ACK/retransmission.
- **Failure isolation**: If `UdpOut.send` returns an error for one peer, `EngineCore` increments `txSendErrors` and continues sending to all remaining peers.
- **Bandwidth math (24 kbps Opus, 20 ms frames = 50 pkt/s)**:
  - Per-packet UDP payload: `32 B` VOICE header + `60 B` Opus payload + `16 B` AES-GCM tag = **`108 bytes`** (`136 bytes` on IPv4 wire including 20 B IP + 8 B UDP).
  - **1 peer**: `108 B * 50 = 5,400 B/s` (**43.2 kbps** UDP payload / **54.4 kbps** IP).
  - **10 peers**: `54,000 B/s` (**432 kbps** UDP payload / **544 kbps** IP).
  - **64-peer cap (worst case)**: `345,600 B/s` (**2.76 Mbps** UDP payload / **3.48 Mbps** IP) from one active talker. Capping `PeerTable` at 64 bounds both memory and peak TX airtime; typical WifiTalkie teams (2–15 phones) consume well under 1 Mbps.

---

## 5. Sender State & Seal-Once Retransmission

- **Per-start `sessionId`**: Drawn from injected `EngineRandom` (4 bytes -> `u32`, non-zero preferred/allowed across `0..0xFFFFFFFFL`) on engine initialization.
- **Session rotation**: Before sealing any packet, if `PacketCrypto.needsSessionRotation(nextSeq)` (`nextSeq >= 0xFFFFFFF0L`), `EngineCore` draws a fresh random `sessionId` distinct from the current one, resets all per-`(roomId, type)` outbound `seq` counters to `0L`, and increments `sessionRotations`. Receivers key `ReplayWindowTable` by `(senderShortId, sessionId, type)`, so old replay windows remain intact and unaffected.
- **Per-`(roomId, type)` `seq` counters**: `VOICE` (`type=1`) and `FLOOR` (`type=2`) maintain independent `u32` sequence counters per room (starting at `0L` and incrementing by `1L` per unique sealed packet).
- **VOICE `timestamp`**: Advances by `ProtocolConstants.VOICE_SAMPLES_PER_FRAME` (`320`, 20 ms at 16 kHz) per voice frame modulo `2^32`.
- **Seal-once rule (`repeat` transmissions)**: When `FloorReducer` emits `SendFloor(action, priority, floorSeq, repeat)` (e.g., `repeat = 3` for `START` and `STOP`), `EngineCore` seals the packet **once** (consuming a single `seq` and `(subkey, nonce)` pair) and transmits the **exact same sealed `ByteArray`** `repeat` times to each live peer. Receivers authenticate the first arriving copy and reject subsequent identical copies as `REPLAY_DUPLICATE` in `ReplayWindow` — never sealing twice with the same `(subkey, nonce)`.

---

## 6. Receive Pipeline & Sink Delivery

`EngineCore.onDatagram(srcIp, srcPort, bytes, nowMs)`:

1. **Catch-all safety**: Wrapped so no exception ever escapes `onDatagram` (unexpected errors increment `rxDropped[INTERNAL_ERROR]` and return).
2. **Decode + Keyring + AEAD + Replay**: Calls `PacketCrypto.openPacket(bytes, keyring, OpenPacketOptions(allowPlaintext = false, replayTable = replayTable, subkeyCache = subkeyCache))`.
   - Plaintext (`flags = 0`), unknown `(roomId, keyEpoch)`, bad GCM tag, malformed header/body, duplicate, or too-old packets increment `rxDropped[reason]` and are dropped immediately.
3. **Address mismatch check**: Checks `PeerTable` for any peer with `peer.shortId == packet.header.senderShortId` and `(peer.ip == srcIp && peer.udpPort == srcPort)`. If no match, increments `addressMismatches` (does **not** mutate `PeerTable`).
4. **Per-room `FloorReducer`**:
   - Looks up or lazily creates the room's `FloorState` using local identity (`localShortId`, `defaultPriority`).
   - For `FloorPacket`: runs `FloorReducer.reduce(state, FloorEvent.RxFloor(packet), nowMs)`.
   - For `VoicePacket`: runs `FloorReducer.reduce(state, FloorEvent.RxVoice(packet.header.senderShortId, floorSeq = null), nowMs)`.
5. **Effect dispatch to `EngineSink` & outbound UDP**:
   - `SendFloor` -> seal once with room's current key epoch (if key present) and fan out `repeat` times.
   - `StartCapture`, `StopCapture`, `StartPlayback(holder)`, `StopPlayback`, `EmitBusy(holder)`, `EmitFloorLost(winner)`, `EmitIdle` -> emitted as typed `EngineSinkEvent`s with `roomId`.
6. **Gated `VoicePayload` delivery**: For a `VoicePacket`, `EngineSink` receives `VoicePayload(roomId, holderShortId, seq, timestamp, payload)` **only if**, after running `FloorReducer.reduce`, `roomState.status == FloorStatus.RECEIVING` and `holder.shortId == packet.header.senderShortId`. Non-holder audio is dropped silently (counted in stats).

---

## 7. Battery-Friendly Ticking (`nextTickDelayMs`)

`EngineCore` owns **no** timers or background threads.

- `nextTickDelayMs(nowMs: Long): Long?`:
  - Returns **`null`** when every room is in `FloorStatus.IDLE` (the 5c-2 runtime schedules **zero** `Handler` wake-ups while idle).
  - When any room is `TALKING`, computes remaining time until `heartbeatIntervalMs` (`500 ms`) and `maxTalkMs` (`60_000 ms`).
  - When any room is `RECEIVING`, computes remaining time until `watchdogMs` (`1_500 ms`).
  - Returns `minDeadline.coerceIn(0L, 50L)` (at most **50 ms** while active).
- `onTick(nowMs: Long)`: Runs `FloorReducer.reduce(state, FloorEvent.Tick, nowMs)` for every non-`IDLE` room, dispatching resulting effects (heartbeats, watchdog releases, maxTalk forced stops), and prunes expired peers from `PeerTable`.

---

## 8. Threading Contract

- `EngineCore` is **single-threaded by contract**: all mutating calls (`setLocalIdentity`, `setRoomKey`, `removeRoomKey`, `onPeerDiscovered`, `onDatagram`, `pttDown`, `pttUp`, `sendVoiceFrame`, `onTick`) execute sequentially on the engine's dedicated `HandlerThread`.
- Bridge queries (`getStatsSnapshot`, `getPeersSnapshot`, `getRoomFloorSnapshot`) read immutable value snapshots (guarded cleanly when invoked from binder/JS threads in 5c-2).

---

## 9. TCP Links & Phase-Aware `FrameAssembler`

TCP connections carry the authenticated peer session channel (`docs/SESSION.md`):

- **Ownership**: Native (5c-2) owns the TCP `ServerSocket`/`Socket` and runs `FrameAssembler(phase)` per link.
- **Phases & strict type filter**:
  - `LinkPhase.HANDSHAKE`: Accepts **only** `SessionFrameType.HS1` (`16`), `HS2` (`17`), and `HS3` (`18`). Any other type (including `RECORD = 19`) is **fatal**. Complete frames are relayed verbatim to JS via `link_handshake_frame` events; JS sends outgoing handshake frames via `linkSendHandshakeFrame`.
  - Once JS finishes the SIGMA handshake, JS calls `linkSetSessionKeys(linkId, sendKey, recvKey, role)`. Native constructs `SecureChannel(sendKey, recvKey)` and flips the link's `FrameAssembler` to `LinkPhase.ESTABLISHED`.
  - `LinkPhase.ESTABLISHED`: Accepts **only** `SessionFrameType.RECORD` (`19`). Any handshake frame (`16..18`) or unknown type is **fatal**. Complete `RECORD` frames are fed directly into `SecureChannel.open(frame)`; decrypted application messages are delivered to JS (`link_message`), while future bulk file transfers will remain in native.
- **Header-first cap check**: As soon as the 6-byte header (`type u8 | version u8 | length u32 BE`) is buffered, `FrameAssembler` validates `version == 1`, phase-allowed `type`, and per-type body length bounds (`HS1 = 97`, `HS2 <= 333`, `HS3 <= 269`, `RECORD in 17..16_401`) **before** allocating or buffering any body bytes.
- **Fail-closed**: Any violation transitions `FrameAssembler` to `Fatal(reason)`, immediately releases its internal buffer, and ignores all subsequent `push(...)` calls.
- **Link limits (enforced by 5c-2 link manager)**:
  - **Max 16 concurrent TCP links total**.
  - **Max 4 concurrent links in `HANDSHAKE` phase** (caps JS responder CPU exposure against bogus `HS1` floods at ~90 ms/handshake).
  - **Handshake deadline** checked against injected `EngineClock` (default `10_000 ms`).

---

## 10. Room-Key Persistence Decision (ADR-012 Resolution -> ADR-022)

Open question from ADR-012 / ADR-019: _"Should native persist room keys so the service can restart without JS?"_

- **Answer for v1: NO** (recorded in **ADR-022**).
- Because `EngineService` uses `START_NOT_STICKY` and `onTaskRemoved -> stop`, the native engine never restarts headlessly without JS. On a JS reload (e.g. dev reload or activity recreation while the process stays alive), `EngineRuntime` is a process-wide singleton, so the in-memory `RoomKeyring` survives intact. On cold start, JS reads keys from `expo-secure-store` and pushes them over the bridge via `setRoomKey`. Native persistence via Android Keystore will be revisited only if headless service restart is ever added in a future version.

---

## 11. Android 16 / 17 Local-Network Permissions Note (for Step 5c-2)

Verified directly against installed Android SDK sources (`C:\Android\Sdk\sources\android-36` and `android-37.0`, `android/net/nsd/NsdManager.java`):

- **Existing manifest permissions (API 24–36)**: `INTERNET`, `ACCESS_NETWORK_STATE` (required by `NsdManager.discoverServices`), `CHANGE_WIFI_MULTICAST_STATE` (for `WifiManager.MulticastLock`, which `NsdManager.java` notes the system manages automatically in foreground from T-ext-7 onward, though still needed in background / older APIs).
- **`NEARBY_WIFI_DEVICES` (API 33+)**: Runtime permission for Wi-Fi Direct / Aware / RTT; verify in 5c-2 whether NSD on API 33–36 requires it on target hardware (NSD multicast discovery itself documents `ACCESS_NETWORK_STATE`).
- **Android 17 / API 37 `ACCESS_LOCAL_NETWORK`**: `android-37.0/android/net/nsd/NsdManager.java` (lines 126–152) documents that apps **targeting API 37+** face restricted local-network access and generally require `android.Manifest.permission.ACCESS_LOCAL_NETWORK` to communicate freely with local LAN peers (or `DiscoveryRequest.FLAG_SHOW_PICKER` for single-device user selection). Not yet enforced on our current API 36 device/target, but step 5c-2 must verify live NSD + UDP/TCP behavior on API 36 and plan for `ACCESS_LOCAL_NETWORK` before raising `targetSdkVersion` to 37.
