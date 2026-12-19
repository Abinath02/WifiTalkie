# WifiTalkie Architecture

WifiTalkie is an offline, serverless Wi-Fi walkie-talkie (push-to-talk voice, chat, and file transfer) for teams operating over local Wi-Fi networks or hotspots. There is no central server, no backend database, and no internet dependency. Android is the first target platform; iOS will follow against the exact same wire protocol.

---

## 1. Layered Folder Structure

```text
src/
  core/       Pure TypeScript domain & protocol layer (platform-neutral)
  state/      Zustand client state stores
  services/   Thin typed TypeScript wrappers around native modules & OS services
  data/       Local persistence / database access layer (added in later milestones)
  ui/         React Native screens, components, navigation, and tactical theme
modules/
  wt-engine/  Local Expo native module (Kotlin on Android; Swift on iOS, not complete yet; see IOS.md)
```

### Dependency Direction

```text
src/ui  --->  src/state  --->  src/services  --->  modules/wt-engine (Native)
  |              |                  |
  v              v                  v
src/core <-------+------------------+
  ^
  |
src/data (later)
```

- **`src/core`** has **zero** runtime dependencies on React Native or Expo (`react-native`, `expo`, `expo-*`). This invariant is mechanically enforced by ESLint (`no-restricted-imports`). It holds wire protocol codecs, floor control state machines, peer/room sync logic, and signed record verification so the logic can be unit-tested in pure Node/Jest and reused across platforms.
- **`src/services`** adapts raw native module bindings (`modules/wt-engine`) into strongly typed, ergonomic TypeScript interfaces and translates native events into domain types.
- **`src/state`** holds Zustand stores that coordinate UI state with `src/core` and `src/services`.
- **`src/data`** will encapsulate local SQLite/storage persistence for rooms, identities, message history, and transfer logs.
- **`src/ui`** renders screens, navigation, and components using the central dark-first tactical theme. It must never invoke native modules directly; it interacts through `src/state` and `src/services`.

---

## 2. JS/TS vs. Native Engine Split

| Responsibility                                                  | Layer                    | Rationale                                                                                 |
| --------------------------------------------------------------- | ------------------------ | ----------------------------------------------------------------------------------------- |
| UI, navigation, theming, haptic/visual feedback                 | **JS/TS (`src/ui`)**     | Rapid cross-platform iteration with React Native + New Architecture (Fabric/TurboModules) |
| Application state & view models                                 | **JS/TS (`src/state`)**  | Predictable reactive state via Zustand                                                    |
| Wire protocol logic, floor control, sync, identity, rooms       | **JS/TS (`src/core`)**   | Single platform-neutral source of truth shared between Android and future iOS             |
| Local persistence (rooms, messages, identities)                 | **JS/TS (`src/data`)**   | Structured local storage decoupled from transport                                         |
| Android Foreground Service & wake/Wi-Fi locks                   | **Native (`wt-engine`)** | OS-enforced lifecycle for background PTT audio and socket persistence                     |
| Peer discovery (UDP broadcast/multicast, mDNS/NSD)              | **Native (`wt-engine`)** | Low-level socket & multicast lock control (`WifiManager.MulticastLock`)                   |
| UDP/TCP sockets (voice datagrams, control, file transfer)       | **Native (`wt-engine`)** | Deterministic framing, low latency, zero JS GC pauses                                     |
| Microphone capture, Opus encode/decode, jitter buffer, playback | **Native (`wt-engine`)** | Real-time audio deadlines cannot tolerate JS thread scheduling or bridge serialization    |

---

## 3. JS ↔ Native Bridge Rules

The Expo Modules API (`modules/wt-engine`) is the sole boundary between JavaScript and the native engine.

1. **Audio frames NEVER cross the JS bridge.**
   - Raw PCM samples and encoded Opus packets stay entirely inside native memory, flowing directly between microphone capture, Opus codec, UDP socket, jitter buffer, and audio playback.
2. **Coarse commands only (JS → Native).**
   - JS invokes high-level lifecycle and control commands such as `ping`, `startEngine`, `stopEngine`, `joinChannel`, `leaveChannel`, `startTalking`, `stopTalking`, and control/sync message sends.
3. **Throttled, structured events only (Native → JS).**
   - Native emits coarse state transitions (e.g., `peerDiscovered`, `peerLost`, `peerTalkingChanged`, `connectionStateChanged`, `transferProgress`) and throttled telemetry:
     - Audio level / VU meter events are capped at **≤ 15 Hz** (minimum ~67 ms interval).
     - Periodic network/jitter/packet-loss stats are emitted at **≤ 1–2 Hz**.
4. **Thin typed wrapper.**
   - `src/services/engine.ts` owns all TypeScript types, event listener subscriptions, and defensive error handling around `modules/wt-engine`. No other file imports from `modules/wt-engine` directly.
5. **Versioned, platform-neutral payloads.**
   - Event and command payloads use plain JSON-compatible primitives/maps so Android (Kotlin) and future iOS (Swift) expose identical JS contracts.

---

## 4. Threading Rules

| Thread / Executor                           | Allowed Work                                                                                                                             | Forbidden Work                                                                                |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| **JS Thread (Hermes)**                      | React rendering, Zustand updates, `src/core` protocol & sync logic, issuing coarse engine commands                                       | Blocking I/O, heavy synchronous crypto loops, per-frame audio processing                      |
| **Android Main / UI Thread**                | View layout/input, Activity/Service lifecycle hooks, fast non-blocking Expo Module method entry                                          | Socket I/O, disk I/O, Opus encoding/decoding, acquiring blocking locks                        |
| **Native Audio Capture / Playback Threads** | Real-time `AudioRecord`/`AudioTrack` (or Oboe), Opus encode/decode, lock-free ring/jitter buffer access (`THREAD_PRIORITY_URGENT_AUDIO`) | Heap allocations on hot paths, blocking socket waits, JS bridge calls, logging on every frame |
| **Native Network / I/O Executor**           | UDP voice send/receive loops, TCP control/chat/file transfers, multicast/mDNS discovery (`Dispatchers.IO` / dedicated socket threads)    | Blocking UI thread, unbounded in-memory buffering of large file transfers                     |
| **Native Bridge Event Dispatcher**          | Throttling/coalescing telemetry (≤ 15 Hz metering) and calling `sendEvent(...)`                                                          | High-frequency unthrottled emission or passing binary audio buffers                           |

---

## 5. Build & Native Generation Model

- **Expo Development Builds (`expo-dev-client`)**: Required because `wt-engine` contains custom Kotlin native code. Expo Go is not supported.
- **Continuous Native Generation (CNG)**: Native `android/` (and future `ios/`) directories are generated deterministically via `npx expo prebuild` from `app.json` and local module configs, and are excluded from Git.
- **Least-Privilege Permissions**: Only permissions required by the current milestone are declared in `app.json`. Additional permissions (e.g., `RECORD_AUDIO`, `FOREGROUND_SERVICE`, `POST_NOTIFICATIONS`) will be added in the milestones that implement those capabilities.
