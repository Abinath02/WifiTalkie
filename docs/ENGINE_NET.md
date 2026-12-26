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
- The native engine never restarts headlessly without JS: when Android ends the process, the service only comes back to say that the phone is offline (ADR-072). On a JS reload (e.g. dev reload or activity recreation while the process stays alive), `EngineRuntime` is a process-wide singleton, so the in-memory `RoomKeyring` survives intact. On cold start, JS reads keys from `expo-secure-store` and pushes them over the bridge via `setRoomKey`. Native persistence via Android Keystore will be revisited only if headless service restart is ever added in a future version.

---

## 11. Android 16 / 17 Local-Network Permissions Note (for Step 5c-2)

Verified directly against installed Android SDK sources (`C:\Android\Sdk\sources\android-36` and `android-37.0`, `android/net/nsd/NsdManager.java`):

- **Existing manifest permissions (API 24–36)**: `INTERNET`, `ACCESS_NETWORK_STATE` (required by `NsdManager.discoverServices`), `CHANGE_WIFI_MULTICAST_STATE` (for `WifiManager.MulticastLock`, which `NsdManager.java` notes the system manages automatically in foreground from T-ext-7 onward, though still needed in background / older APIs).
- **`NEARBY_WIFI_DEVICES` (API 33+)**: Runtime permission for Wi-Fi Direct / Aware / RTT; verify in 5c-2 whether NSD on API 33–36 requires it on target hardware (NSD multicast discovery itself documents `ACCESS_NETWORK_STATE`).
- **Android 17 / API 37 `ACCESS_LOCAL_NETWORK`**: `android-37.0/android/net/nsd/NsdManager.java` (lines 126–152) documents that apps **targeting API 37+** face restricted local-network access and generally require `android.Manifest.permission.ACCESS_LOCAL_NETWORK` to communicate freely with local LAN peers (or `DiscoveryRequest.FLAG_SHOW_PICKER` for single-device user selection). Not yet enforced on our current API 36 device/target, but step 5c-2 must verify live NSD + UDP/TCP behavior on API 36 and plan for `ACCESS_LOCAL_NETWORK` before raising `targetSdkVersion` to 37.

---

## 12. Android Adapters (Step 5c-2a — Verified Against Installed Sources)

### 12.1 `expo-modules-core` Binary Type Mapping & Bridge Encoding Decision

Verified in installed `node_modules/expo-modules-core/android`:

- **Function/AsyncFunction arguments**: `ByteArrayTypeConverter.kt:8–14` + `TypeConverterProvider.kt:240` map Kotlin `ByteArray` to `CppType.UINT8_TYPED_ARRAY` (`Uint8Array` in JS).
- **Return values & `sendEvent` payloads**: `ReturnType.kt:35`, `JSTypeConverter.kt:93–100`, `JSTypeConverterProvider.kt:45,73`, and `FollyDynamicExtensionConverter.kt:9–39` serialize `ByteArray` into an internal `"__expo_dynamic_extension__#<id>"` string indirection for JSI unpacking rather than a plain map value.
- **Decision (ADR-023)**: All binary bridge fields (32-byte room keys, 32-byte `peerId`/`teamId`, 8-byte `shortId`, and future ~300-byte handshake frames) cross the JS <-> Kotlin bridge as **lowercase hex strings** (`String`). Control payloads are tiny, hex strings require zero `FollyDynamicExtensionConverter` indirection, work uniformly across `Function`/`AsyncFunction`/`sendEvent`, and stay trivially mockable in Jest.

### 12.2 `sendEvent` Thread Safety From the Engine `HandlerThread`

- **Verdict: SAFE** to invoke `sendEvent("onEngineEvent", payload)` directly from the `wt-engine` `HandlerThread` (non-JS, non-main thread).
- **Source proof**:
  1. `node_modules/expo-modules-core/android/src/main/java/expo/modules/kotlin/modules/Module.kt:50–51`: `sendEvent(name, body: Map<String, Any?>)` calls `moduleEventEmitter?.emit(name, body)`.
  2. `node_modules/expo-modules-core/android/src/main/java/expo/modules/kotlin/events/KModuleEventEmitterWrapper.kt:42–51`: converts the map via `toJSValueExperimental()` and calls `JNIUtils.emitEvent(jsObject, runtimeContext.jsiContext, eventName, eventBody)`.
  3. `node_modules/expo-modules-core/android/src/main/cpp/JNIUtils.cpp:183–205` and `218–234`: `jsiContext->runtimeHolder->jsInvoker->invokeAsync([...] { ... EventEmitter::emitEvent(rt, ...); });` dispatches asynchronously onto React Native's JS thread (`jsInvoker->invokeAsync`), never touching `jsi::Runtime` on the calling thread.
- `WtEngineModule` additionally wraps `sendEvent` in `runCatching` to stay safe during React context teardown/reload.

### 12.3 `NsdManager` API Matrix (Installed Android 36 & 37 SDK Sources)

| Topic                    | Verified SDK Fact (Source Citation)                                                                                                                                                                                                                                                                                                                       | `NsdAdapter` Strategy                                                                                                                                                                                                                                       |
| :----------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deprecated resolve API   | `resolveService(info, listener)` (`android-36/.../NsdManager.java:1619–1622`) and `resolveService(info, executor, listener)` (`1638–1648`) are `@Deprecated` (one-shot, may miss addresses or go stale).                                                                                                                                                  | Use legacy `resolveService` **only** on API 24–33 through a strict **single-in-flight queue** with bounded retry + backoff on `FAILURE_ALREADY_ACTIVE` (`3`, line 870).                                                                                     |
| API 34+ replacement      | `registerServiceInfoCallback(info, executor, callback)` (`NsdManager.java:1693`) + `unregisterServiceInfoCallback(callback)` (`1720`). Live `onServiceUpdated`, `onServiceLost`, `onServiceInfoCallbackRegistrationFailed`, `onServiceInfoCallbackUnregistered`.                                                                                          | On API 34+, register a tracked `ServiceInfoCallback` per discovered service instance (capped to prevent unbounded registrations) and unregister every callback on `onServiceLost` and `stop()`.                                                             |
| Host & TXT attributes    | `NsdServiceInfo.getHost()` is `@Deprecated` (`NsdServiceInfo.java:142–145`); API 34+ uses `getHostAddresses()` (`180`). `setAttribute(String, byte[])` is `@UnsupportedAppUsage` hidden (`357–358`); public API is `setAttribute(String, String)` (`408`) and `getAttributes(): Map<String, byte[]>` (`428`).                                             | Use `setAttribute(k, v.toString(US_ASCII))` when advertising `DiscoveryCodec.encode(...)` and pass `getAttributes()` directly into `DiscoveryCodec.decode(...)`. Prefer IPv4 from `getHostAddresses()` on API 34+, falling back to `getHost()` on API < 34. |
| Multicast lock           | `android-37.0/.../NsdManager.java:118–123`: required on API < 33 (or T ext < 7) even in foreground; system manages foreground multicast from T ext 7 onward, but background FGS operation still benefits from `MulticastLock`.                                                                                                                            | Already held by `LockManager` (`CHANGE_WIFI_MULTICAST_STATE`) while engine is `RUNNING` and released deterministically on every stop path.                                                                                                                  |
| Permissions by API level | **API 24–32**: `INTERNET`, `ACCESS_NETWORK_STATE`, `CHANGE_WIFI_MULTICAST_STATE` (install-time). **API 33–36**: plus runtime `NEARBY_WIFI_DEVICES` (`neverForLocation`, no location required). **API 37+**: plus runtime `ACCESS_LOCAL_NETWORK` (`android-37.0/.../NsdManager.java:126–152, 1309–1317`; missing returns `FAILURE_PERMISSION_DENIED = 7`). | Check `NEARBY_WIFI_DEVICES` on API 33+ and `ACCESS_LOCAL_NETWORK` on API 37+ before starting NSD discovery; return typed permission error without crashing when denied.                                                                                     |

### 12.4 Wi-Fi Socket Binding & Hotspot Fallback

- `ConnectivityManager.allNetworks` is inspected for an active `Network` having `NetworkCapabilities.TRANSPORT_WIFI` (non-VPN).
- When a Wi-Fi client `Network` is active:
  - `UdpAdapter` binds its `DatagramSocket` (created with `SO_REUSEADDR`) via `wifiNetwork.bindSocket(socket)` (`android-36/.../Network.java:381`) so outbound UDP packets route over Wi-Fi even if cellular data is active.
  - `ServerSocket` binds to wildcard `0.0.0.0:tcpPort` with `SO_REUSEADDR` (accepting connections on the local Wi-Fi IPv4 address), while outbound client sockets (5c-2b) will use `wifiNetwork.bindSocket(socket)` (`Network.java:400`).
  - Local Wi-Fi IPv4 address is read from `ConnectivityManager.getLinkProperties(wifiNetwork)` for `getNetSnapshot().boundAddress`.
- **Hotspot mode (phone is itself the Wi-Fi AP)**: No `TRANSPORT_WIFI` client `Network` exists in `ConnectivityManager`. Both `DatagramSocket` and `ServerSocket` remain bound to wildcard `0.0.0.0` (`SO_REUSEADDR`) without failing startup, and `boundAddress` falls back to scanning `NetworkInterface.getNetworkInterfaces()` for an up, non-loopback IPv4 interface (`wlan*`/`ap*`/`swlan*`).

### 12.5 Module Manifest & JS Runtime Permissions

**Module manifest (`modules/wt-engine/android/src/main/AndroidManifest.xml`)**:

- Install-time: `WAKE_LOCK`, `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_MICROPHONE`, `INTERNET`, `ACCESS_NETWORK_STATE`, `ACCESS_WIFI_STATE`, `CHANGE_WIFI_MULTICAST_STATE`.
- Runtime: `RECORD_AUDIO`, `POST_NOTIFICATIONS` (API 33+), `NEARBY_WIFI_DEVICES` (`android:usesPermissionFlags="neverForLocation"`, API 33+), `ACCESS_LOCAL_NETWORK` (API 37+).

**JS runtime permission requests (`src/services/permissions.ts`)**:

- API 24–32: `RECORD_AUDIO` (engine start).
- API 33–36: `RECORD_AUDIO`, `POST_NOTIFICATIONS`, `NEARBY_WIFI_DEVICES`.
- API 37+: additionally `ACCESS_LOCAL_NETWORK`.

### 12.6 PC Test Peer Scripts (`scripts/dev/`)

Pure Node.js (built-in `dgram`, `net`, `fs` only; excluded from the Expo app bundle) test harnesses for one-phone verification against the PC on the same Wi-Fi subnet:

- `scripts/dev/udp-inject.mjs`: sends exact sealed packets from `spec/vectors/envelope_random.json` or `spec/vectors/crypto.json`, prints `(roomId, keyEpoch, roomKeyHex)` for DEV loading, and supports replay, single-bit tamper, unknown-room, and wrong-epoch injection.
- `scripts/dev/tcp-probe.mjs`: exercises the 5 `TcpLinkManager` / `FrameAssembler` hostile scenarios (oversize header, `RECORD` during `HANDSHAKE`, 6 idle connections vs 4-handshake cap + deadline, random garbage, and 17+ connection link cap).
- **mDNS browse note**: `dns-sd` is not installed on this Windows host, so PC-side mDNS browsing was not verified; on-device NSD registration and TXT attributes (`v=1`, `pid`, `tag`, `tcp=50015`, `udp=50005`) were verified directly via `adb shell dumpsys servicediscovery` on Galaxy A16 (SDK 36).

### 12.7 Single-Phone Verification Summary (Galaxy A16, Android 16 / SDK 36, DEV)

- Bound UDP `50005` (`udp6:C355`) and TCP `50015` (`tcp6:C35F`) verified under app UID `10230` (`wlan0` `172.20.10.5/28`), cleanly released on `stop()`, and cleanly rebound on restart (`SO_REUSEADDR`) across 10 consecutive start/stop cycles (`FDs` 197 -> 194, `Threads` 63 -> 64, zero `EADDRINUSE`).
- PC `udp-inject.mjs` suite: `rxOk=20`, `REPLAY_DUPLICATE=1`, `AUTH_FAILED=1`, `UNKNOWN_KEY=2` (unknown room + wrong epoch).
- PC `tcp-probe.mjs` scenarios 1–5: all PASS (`Threads` 65 -> 65, zero leaks).
- 60-second idle window (`RUNNING`, all rooms `IDLE`): `schedulerWakeups = 0` (`0 -> 0`).
- Key hygiene: 0 key matches across 31.3 MB of full device `logcat` for all 21 loaded vector room keys.
- Permission denial: revoking `NEARBY_WIFI_DEVICES` returns typed `PERMISSION_NEARBY_WIFI_DENIED` without crashing.
- Not verified: no-Wi-Fi-network case, PC `dns-sd` browse, and Android API 24–33 / API 37 runtime behavior.

---

## 13. Links and Liveness (Step 5c-2b)

### 13.1 Peer Liveness Policy (ADR-024)

Android `NsdManager` resolves a peer once and does **not** re-announce it periodically while idle. Under ADR-022's standalone 30 s TTL, two quiet phones on the same Wi-Fi LAN would drop each other after 30 s even while healthy.

In Step 5c-2b, a discovered peer entry in `PeerTable` is considered **alive** if **any** of the following holds:

1. **NSD present (`nsdPresent == true`)**: NSD resolved the peer after our last network change and has not reported `onServiceLost` for that service instance.
2. **Open authenticated link (`linkOpen == true`)**: Native currently holds an `ESTABLISHED` TCP link associated with that `peerId`.
3. **Fallback TTL (`nowMs - lastSeenMs < peerTtlMs`, default `30_000 ms`)**: Applies when neither (1) nor (2) holds (for example after `onServiceLost` or link close). `lastSeenMs` is refreshed by NSD updates **and** by any authenticated UDP packet (`PacketCrypto.openPacket` succeeded) arriving from the peer's exact `(ip, udpPort)` (addresses are still discovery-only; a UDP packet from a mismatched source never mutates `PeerTable` and increments `addressMismatches`).

A link can open before discovery has found the peer. Its marks (`authenticated`, `linkOpen`) then wait in `PeerTable` until the peer is added (ADR-073).

**Network-change reset**: `EngineRuntime` registers a `ConnectivityManager.NetworkCallback` for `TRANSPORT_WIFI`. When the active Wi-Fi network is lost or switches to a different network/IPv4 address:

- `EngineCore.onNetworkChanged()` clears all stale peer addresses from `PeerTable` (`peers` event emitted).
- `TcpLinkManager` closes all active TCP links (`reason = "NETWORK_CHANGED"`).
- `UdpAdapter` re-binds to the new Wi-Fi network (or hotspot wildcard fallback) when connectivity returns.
- If discovery was requested, `NsdAdapter` stops and restarts registration + browsing so all peers are freshly re-resolved on the new network.

**Idle TCP link keepalive (ADR-024, ADR-056)**:

- **Choice**: Native uses a 1-byte inner framing tag inside `SecureChannel` (`0x00` = native keepalive PING, `0x01 || payload` = application message preserving 0-byte payloads, `0x02` = native keepalive PONG) and sends **one** encrypted `[0x00]` keepalive `RECORD` frame (`24 bytes` on the wire: `6 B header + 1 B flag + 1 B tag + 16 B AES-GCM tag`) after **60 seconds** (`60_000 ms`) without hearing the peer (whatever this side sends; at most one per period), alongside TCP `SO_KEEPALIVE`. Upon receiving `[0x00]`, the peer replies silently with `[0x02]` (`24 bytes`) without waking JS, refreshing both sides' `lastRxMs`.
- **Battery impact**: Once a link enters `ESTABLISHED`, its reader socket timeout switches from `500 ms` (used only during `HANDSHAKE` to enforce the 10 s deadline) to `60_000 ms`, so an idle link causes at most **1 exchange per 60 s** (`48 bytes/min` round-trip) with **zero** JS wake-ups. When no links exist, zero timers run. Battery impact is measured in Step 5c-3.
- If `2` consecutive keepalive intervals (`120_000 ms`) pass without any received frame or a write fails, the link closes with `KEEPALIVE_TIMEOUT` / `IO_ERROR`.

### 13.2 Native TCP Link State Machine

```
                  connectLink(peerId)
   [NONE] ─────────────────────────────────► CONNECTING (outbound, Wi-Fi bound, 5s timeout)
      │                                           │
      │ inbound accept()                          │ TCP connected
      ▼                                           ▼
   HANDSHAKE ◄────────────────────────────────────┘
      │  • FrameAssembler(HANDSHAKE): accepts ONLY types 16..18 (HS1/HS2/HS3)
      │  • 10 s deadline from open -> HANDSHAKE_TIMEOUT
      │  • Relays frames byte-exact to/from JS (never inspects handshake bodies)
      │  • setSessionKeys(linkId, role, sendKeyHex, recvKeyHex) — ONCE, only in HANDSHAKE
      ▼
   ESTABLISHED
      │  • SecureChannel(sendKey, recvKey) + FrameAssembler(ESTABLISHED, type 19 only)
      │  • Application messages (<= 65,535 B since 5c-2d, ADR-026) decrypted and emitted via linkMessage
      │  • 0-byte opened RECORD treated as keepalive (not forwarded to JS)
      │  • Any bad tag, gap, duplicate, bad flag, or handshake frame -> RECORD_FATAL
      ▼
   CLOSED (reason emitted via linkClosed; SecureChannel keys scrubbed)
```

**Initiator & duplicate-link rules**:

- **Initiator**: Between any two team peers, the device with the **strictly lower 32-byte `peerId`** (unsigned byte-by-byte lexicographic comparison, `0x00 < ... < 0xFF`) initiates `connectLink(peerIdHex)`. The higher `peerId` only accepts inbound connections.
- **One link per authenticated peer pair, newest wins (ADR-027)**: When `setSessionKeys` promotes a link for `peerIdHex` into `ESTABLISHED` and another `ESTABLISHED` link already exists for that same `peerIdHex`, native closes the **older** link with `reason = "REPLACED_BY_NEWER_LINK"` (its NSD entry is kept), increments `duplicateLinksClosed`, and then establishes the **newer** link; the old link's `linkClosed` is emitted before the new link's `linkEstablished`. Only if yet another link won a race in between is the newer link closed with `DUPLICATE_LINK`. (Before ADR-027 native kept the existing link and probed it, so a half-open socket after a peer Wi-Fi toggle delayed recovery by up to ~60 s.)
- **Limits (unchanged from ADR-022)**: Max `16` active links total (`LINK_CAP_REACHED`), max `4` concurrent links in `CONNECTING`/`HANDSHAKE` (`HANDSHAKE_CAP_REACHED`), outbound connect timeout `5_000 ms`, handshake deadline `10_000 ms` (`HANDSHAKE_TIMEOUT`), per-link bounded write queue (`32` frames).

### 13.3 Role-to-Floor-Priority Mapping

JS derives the local floor priority from the verified member certificate (`IdentityService`) and pushes it via `setLocalIdentity`:

| Member Cert `role` | Floor Priority | Value | Notes                                                                       |
| :----------------- | :------------- | ----: | :-------------------------------------------------------------------------- |
| `member` (`0`)     | `NORMAL`       |   `0` | Default member priority                                                     |
| `supervisor` (`1`) | `SUPERVISOR`   |   `1` | Preempts `member`                                                           |
| `admin` (`2`)      | `ADMIN`        |   `2` | Preempts `supervisor` and `member`                                          |
| DEV override only  | `EMERGENCY`    |   `3` | Never assigned from cert; only via `__DEV__` `devPttDown(roomId, priority)` |

### 13.4 JS `LinkService` Policy (`src/services/link.ts`)

- **Real identity sync**: On engine start and after any team creation, welcome acceptance, or room-key rotation, `EngineIdentitySync` reads local identity + every room key/epoch from `IdentityService` and pushes `setLocalIdentity` and `setRoomKey` to native (computing only a 4-byte SHA-256 fingerprint for public UI display; zero keys in Zustand/logs).
- **Concurrency cap**: At most **2** JS SIGMA handshakes run concurrently (inbound or outbound); additional pending handshakes queue in FIFO order (bounded by native's 4-handshake cap) to avoid saturating the JS thread (~250 ms/handshake).
- **Retry backoff**: Failed outbound attempts or peer failures (including `expectedPeerId` mismatch) close the link and place that `peerId` on exponential backoff: **`5 s -> 10 s -> 20 s -> 40 s -> 80 s -> 160 s -> 300 s` (cap 5 min)**, reset upon successful `ESTABLISHED` or peer IP/network change.
- **Core verification**: All handshakes run through `src/core/session/Handshake` and `MemberDirectory` (pinned team `rootPub`, `expectedPeerId` for outbound, cert verification, revocation check, self-connection rejection). After `Handshake` completes, JS pushes `(role, sendKeyHex, recvKeyHex)` via `setSessionKeys` and marks the peer authenticated via `setPeerAuthenticated(peerIdHex, true)`.

### 13.5 DEV Synthetic Voice, Sender/Receiver Accounting & Diagnostics (Step 5c-2c)

- **`devStartSyntheticVoice(roomId)` / `devStopSyntheticVoice(roomId)`** (`__DEV__` + `FLAG_DEBUGGABLE` only): Uses `AbsoluteVoiceScheduler` (`engine.core.net`) with `Handler.postAtTime(start + n * 20 ms)` on `SystemClock.uptimeMillis()` **only while talking** in `roomId`, sealing and sending a 60-byte synthetic `VOICE` payload through `EngineCore.sendVoiceFrame` with zero drift accumulation. Wake-ups more than `2` periods (`40 ms`) late skip missed frames rather than bursting and increment `lateCount`.
- **Sender stats (`VoiceTxStatsSnapshot`)**: Exported in `netSnapshot.voiceTxStats` and `stats` events: `framesSent`, `intervalMeanMs`, `intervalP95Ms`, `intervalMaxMs`, `lateCount`.
- **Per-sender receiver stats (`VoiceRxSenderStats`, pure Kotlin in `EngineCore`)**: Tracked per `(roomId, senderShortId)` for forwarded `VOICE` packets (`framesReceived`, `seqGaps`, `interArrivalMeanMs`, `interArrivalP95Ms`, `interArrivalMaxMs` over last `2,048` deltas).
- **Explicit receiver voice accounting (`VoiceRxAccountingSnapshot`)**: Exported in `netSnapshot.voiceRxAccounting` and `stats` events (`framesReceived`, `framesForwarded`, `dropsByReason` including `after_stop`, `not_holder_yet`, `self_echo`, `other_not_holder`, and pre-auth header-identified VOICE drops). `EngineRuntime` force-flushes a `stats` event on `EngineSinkEvent.Idle` (`FLOOR STOP` / watchdog).
- **DEV resource snapshot (`devResourceSnapshot()`)**: `FLAG_DEBUGGABLE`-only bridge function that reads `/proc/self/fd` (`Os.readlink`) and `/proc/self/task/*/comm` for its own process and returns `{ totalFds, fdsByType, totalThreads, threadsByPrefix }`.
- **Logcat hygiene scanner (`scripts/dev/scan-logcat.mjs`)**: Node built-ins only; reads `adb -s <serial> logcat -d` on stdin and prints total bytes scanned plus every distinct 64-hex-character string and count for public/secret classification.

### 13.6 DEV Paste Relay (`scripts/dev/paste-relay.mjs`)

- **Purpose**: Moves onboarding text payloads (`WTINV1:`, `WTREQ1:`, `WTWEL1:`) between two USB-connected test phones without manual typing or flaky `adb shell input text`.
- **Host server**: `node scripts/dev/paste-relay.mjs` binds strictly to `127.0.0.1:8099` (Node built-ins only, `PUT /slot/<name>` and `GET /slot/<name>`, plain text, max `64 KiB`).
- **Device wiring**: Run `adb -s <serial> reverse tcp:8099 tcp:8099` for each phone. Debug builds already enable `android:usesCleartextTraffic="true"` in `android/app/src/debug/AndroidManifest.xml` (release builds do not, and all relay UI/fetch code on `IdentityDebugScreen` is gated under `__DEV__`).
- **UI**: `IdentityDebugScreen` exposes `"Put to relay"` / `"Get from relay"` buttons for slots `invite`, `request`, and `welcome`.
