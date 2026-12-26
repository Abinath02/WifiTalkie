# WifiTalkie Android Native Engine (`modules/wt-engine`)

## 1. Overview & Scope (Step 5a)

The Android native engine (`modules/wt-engine`) owns long-lived background execution, OS foreground-service lifecycle, power/Wi-Fi/multicast locks, and (in later steps) real-time UDP/TCP networking and Opus audio I/O.

**In scope for Step 5a (engine skeleton)**:

- Pure-JVM lifecycle state machine and lock abstraction (`engine.core`)
- Android foreground service (`foregroundServiceType="microphone"`), runtime permission checks, ongoing notification with `"Go offline"` action, and power/Wi-Fi/multicast lock management (`engine.android`)
- Dedicated engine `HandlerThread` (`wt-engine`)
- Process-wide singleton `EngineRuntime` that survives React Native JS reloads
- Typed Expo Modules bridge (`WtEngineModule.kt`, see [`docs/ENGINE_BRIDGE.md`](./ENGINE_BRIDGE.md))

**Explicitly out of scope for Step 5a**:

- No sockets, no NSD/mDNS discovery, no audio capture/playback, no Opus, no room or identity keys in native.

---

## 2. Architecture Layers

```
┌──────────────────────────────────────────────────────────────────────┐
│ JS / React Native (src/ui, src/state, src/services)                  │
│   ChannelsScreen (__DEV__ panel)                                     │
│     -> useEngineStore (Zustand, PUBLIC state only)                   │
│     -> src/services/engine.ts (never-throwing typed wrapper)         │
│     -> src/services/permissions.ts (RN PermissionsAndroid)           │
├──────────────────────────────────────────────────────────────────────┤
│ Expo Module JS Binding (modules/wt-engine/src/)                      │
│   WtEngineModule.ts + WtEngine.types.ts                              │
├──────────────────────────── JSI / Bridge ────────────────────────────┤
│ Expo Module Native Adapter (com.abinath.wifitalkie.wtengine)         │
│   WtEngineModule.kt (thin command/event adapter, OnCreate/OnDestroy) │
├──────────────────────────────────────────────────────────────────────┤
│ Android Platform Layer (engine.android)                              │
│   EngineRuntime (process-wide singleton + HandlerThread)             │
│   EngineService (foreground Service, see ADR-072)                   │
│   LockManager (implements LockSet: WakeLock, WifiLock, MulticastLock)│
│   NotificationHelper (channel "wt_engine", ongoing + Stop action)    │
│   PermissionChecks (RECORD_AUDIO, POST_NOTIFICATIONS, battery opt)   │
├──────────────────────────────────────────────────────────────────────┤
│ Pure JVM Core (engine.core — ZERO android.* imports)                 │
│   EngineStateMachine (thread-safe lifecycle + LockSet coordination)  │
│   EngineState, EngineErrorReason, EngineEvent, LockSet               │
└──────────────────────────────────────────────────────────────────────┘
```

Keeping `engine.core` completely free of `android.*` imports allows deterministic JVM unit tests (`:wt-engine:testDebugUnitTest`) for state transitions, idempotency, concurrency, and exact lock acquire/release invariants without Robolectric or an emulator.

---

## 3. Thread Model

- **Dedicated Engine Thread (`HandlerThread("wt-engine")`)**:
  - Created by `EngineRuntime` when a start sequence begins (`STOPPED -> STARTING`).
  - All state-machine transitions, lock acquire/release operations, and future audio/network work execute on this `HandlerThread`.
  - Quit cleanly (`quitSafely()`) whenever the engine returns to `STOPPED` (normal stop, notification stop, startup error, or `onDestroy`).
- **Android Main Thread**:
  - Never blocks on engine work or waits on locks/I/O.
  - `EngineService.onStartCommand()` performs only the required immediate `startForeground(...)` call and posts the transition/lock-acquisition work to the engine `HandlerThread`.
- **Bridge / Expo Async Queue**:
  - `getStatus()` and `openBatterySettings()` are lightweight, non-blocking synchronous reads/intent launches.
  - `start()` and `stop()` are `AsyncFunction`s that coordinate with `EngineRuntime` via a completion callback without blocking the Android main thread or the JS thread.

---

## 4. Lifecycle State Machine

```mermaid
stateDiagram-v2
    [*] --> STOPPED
    STOPPED --> STARTING : requestStart()
    STARTING --> RUNNING : serviceForegroundStarted() / LockSet.acquire()
    STARTING --> STOPPED : startupError(reason) / cancelStop()
    RUNNING --> STOPPING : requestStop(reason)
    STOPPING --> STOPPED : stopped() / LockSet.release()
```

### Invariants

1. **Ordered transitions**: Valid transitions are `STOPPED -> STARTING`, `STARTING -> RUNNING`, `STARTING -> STOPPED`, `RUNNING -> STOPPING`, and `STOPPING -> STOPPED`.
2. **Idempotency**:
   - `start()` while `RUNNING` is a no-op and returns `{ ok: true }`.
   - `stop()` while `STOPPED` is a no-op and returns `{ ok: true }`.
   - Concurrent `start()` calls while `STOPPED`/`STARTING` coalesce into **one** `STOPPED -> STARTING -> RUNNING` transition; callers await the same startup outcome.
3. **Lock safety**:
   - `LockSet.acquire()` is invoked **exactly once** upon entering `RUNNING`.
   - `LockSet.release()` is invoked **exactly once** on every stop path (normal JS stop, notification `"Go offline"` action, `onDestroy`, and any error path if locks were acquired).
4. **Error recovery**:
   - Failure during `STARTING` emits an `error` event and transitions `STARTING -> STOPPED` with the typed reason (`PERMISSION_RECORD_AUDIO_DENIED`, `START_NOT_ALLOWED`, or `SERVICE_START_FAILED`).

---

## 5. Permissions

Manifest entries for the engine live in `modules/wt-engine/android/src/main/AndroidManifest.xml` (merged automatically by Gradle; `android/` is CNG-generated and never hand-edited). Existing network permissions live in `app.json`.

| Permission                                         | Why Needed                                                                                                                                 | Type                | API Level                                 | Declared In                  |
| :------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------- | :------------------ | :---------------------------------------- | :--------------------------- |
| `android.permission.WAKE_LOCK`                     | Hold `PARTIAL_WAKE_LOCK` (`wt:engine`) so CPU timers/audio/network survive screen-off                                                      | Install-time        | All (minSdk 24+)                          | `modules/wt-engine` manifest |
| `android.permission.FOREGROUND_SERVICE`            | Run `EngineService` as a foreground service                                                                                                | Install-time        | API 28+ (Android 9)                       | `modules/wt-engine` manifest |
| `android.permission.FOREGROUND_SERVICE_MICROPHONE` | Declare `foregroundServiceType="microphone"` on `EngineService`                                                                            | Install-time        | API 34+ (Android 14)                      | `modules/wt-engine` manifest |
| `android.permission.RECORD_AUDIO`                  | Required runtime prerequisite before `startForeground(..., FOREGROUND_SERVICE_TYPE_MICROPHONE)` on API 34+, and for future PTT mic capture | Runtime (dangerous) | API 23+ (enforced for mic FGS on API 34+) | `modules/wt-engine` manifest |
| `android.permission.POST_NOTIFICATIONS`            | Show the ongoing foreground-service notification in the notification shade                                                                 | Runtime (dangerous) | API 33+ (Android 13)                      | `modules/wt-engine` manifest |
| `android.permission.INTERNET`                      | LAN sockets (future steps)                                                                                                                 | Install-time        | All                                       | `app.json`                   |
| `android.permission.ACCESS_NETWORK_STATE`          | Network state inspection                                                                                                                   | Install-time        | All                                       | `app.json`                   |
| `android.permission.ACCESS_WIFI_STATE`             | Query Wi-Fi state / create Wi-Fi locks                                                                                                     | Install-time        | All                                       | `app.json`                   |
| `android.permission.CHANGE_WIFI_MULTICAST_STATE`   | Acquire `WifiManager.MulticastLock` (`wt:mcast`)                                                                                           | Install-time        | All                                       | `app.json`                   |

> **Not added in Step 5a**: `NEARBY_WIFI_DEVICES` and other discovery/Bluetooth permissions are intentionally omitted until the LAN discovery step.

---

## 6. Android 12 / 14 / 15 Foreground-Service Rules

- **API 24–28 (`minSdk = 24`)**: `EngineService` calls the 2-argument `startForeground(notificationId, notification)`. On API 26+, `ContextCompat.startForegroundService()` is used and the `"wt_engine"` `NotificationChannel` (`IMPORTANCE_LOW`) is created before posting.
- **API 29+ (Android 10+)**: `EngineService` calls the 3-argument `startForeground(notificationId, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)` (`0x80`).
- **API 31+ (Android 12+) — Background Start Restrictions**: Calling `startForegroundService()` when the app is not in an eligible foreground state throws `ForegroundServiceStartNotAllowedException`. `EngineRuntime` and `EngineService` catch it explicitly, return the state machine to `STOPPED`, emit `{ type: 'error', code: 'START_NOT_ALLOWED', ... }`, and resolve `start()` with `{ ok: false, reason: 'START_NOT_ALLOWED' }` without crashing.
- **API 33+ (Android 13+) — `POST_NOTIFICATIONS`**: Denying `POST_NOTIFICATIONS` does **not** block `startForeground()` from succeeding and does not crash the service; Android runs the foreground service normally while suppressing the notification from the user's shade (it still appears in the system's Active Apps foreground-service panel).
- **API 34+ / 35+ (Android 14 / 15) — Microphone FGS Prerequisite**: A service declared with `android:foregroundServiceType="microphone"` requires both manifest `FOREGROUND_SERVICE_MICROPHONE` and runtime `RECORD_AUDIO` granted **before** `startForeground()` is called; otherwise Android throws `SecurityException`. WifiTalkie checks `RECORD_AUDIO` before starting the service (failing fast with `PERMISSION_RECORD_AUDIO_DENIED`, starting no service and posting no notification) and also catches `SecurityException` in `EngineRuntime` and `EngineService` as defense-in-depth.

---

## 7. Power & Wi-Fi Locks

`LockManager` (implementing `engine.core.LockSet`) manages three non-reference-counted locks (`setReferenceCounted(false)` on all three), acquired once on entering `RUNNING` and released once on every stop path.

| Lock                        | Tag         | Mode / Parameters                                                                                  | What It Holds                                                                   | Cost & SDK-Verified Caveats                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| :-------------------------- | :---------- | :------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PowerManager.WakeLock`     | `wt:engine` | `PARTIAL_WAKE_LOCK`, `acquire(14_400_000L)` (4-hour safety timeout, renewed while online, ADR-072) | Keeps the CPU running when the screen turns off                                 | Prevents CPU sleep; noticeable battery drain. Safety timeout bounds accidental leaks if the process misbehaves; periodic renewal will be added when continuous audio sessions are implemented.                                                                                                                                                                                                                                                                                                                         |
| `WifiManager.WifiLock`      | `wt:wifi`   | `WIFI_MODE_FULL_LOW_LATENCY` (`4`) on API 29+; `WIFI_MODE_FULL_HIGH_PERF` (`3`) on API 24–28       | Requests low-latency Wi-Fi scheduling from the WLAN driver                      | **Verified in Android 36 SDK source (`android/net/wifi/WifiManager.java:1877–1916`)**: `WIFI_MODE_FULL_HIGH_PERF` is `@Deprecated` and automatically replaced by `WIFI_MODE_FULL_LOW_LATENCY` with all of its restrictions. `WIFI_MODE_FULL_LOW_LATENCY` is **only active when (1) connected to an AP, (2) screen is ON, and (3) acquiring app is in the foreground**. May reduce battery life, throughput, and Wi-Fi scan frequency while active. Does **not** keep Wi-Fi active through Doze when the screen is off. |
| `WifiManager.MulticastLock` | `wt:mcast`  | `createMulticastLock("wt:mcast")`                                                                  | Disables Wi-Fi multicast packet filtering so LAN multicast frames reach the app | Causes noticeable battery drain because the Wi-Fi stack and CPU must inspect all multicast traffic on the subnet; must be released immediately on stop.                                                                                                                                                                                                                                                                                                                                                                |

---

## 8. Doze & Battery-Optimization Exemption

**Android Doze can suspend network access for a stationary, screen-off phone even when a foreground service and `PARTIAL_WAKE_LOCK` are running.**

Because WifiTalkie must stay reachable over local Wi-Fi when a phone sits idle in a pocket or on a desk with the screen off, users will need to grant WifiTalkie an unrestricted battery / battery-optimization exemption. In Step 5a:

- `getStatus()` reports `batteryOptimizationIgnored` via `PowerManager.isIgnoringBatteryOptimizations(packageName)`.
- `openBatterySettings()` opens the system battery-optimization list (`Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS`), which requires **no** special manifest permission.
- Actual Doze network suspension and exemption behavior under real LAN traffic will be tested on-device in **step 5c**.

### 8.1 On-device result (step 5c-3, 2026-12-11)

Tested on both phones with **no** battery-optimization exemption (`cmd deviceidle whitelist` did not list the app). The idle phone was forced into deep Doze with `input keyevent 223` (screen off), `dumpsys battery unplug` and `dumpsys deviceidle force-idle` (`deep=IDLE`), held there for 150 s, while the other phone sent 5 live chat messages 2 s apart over the authenticated TCP link.

| Idle phone (deep Doze)    | Sender | Delivered and ACKed | ACK p50 / max | Link during 150 s idle  |
| ------------------------- | ------ | ------------------- | ------------- | ----------------------- |
| A21s (Android 12, SDK 31) | A16    | 5 / 5               | 429 / 531 ms  | stayed up, no reconnect |
| A16 (Android 16, SDK 36)  | A21s   | 5 / 5               | 544 / 589 ms  | stayed up, no reconnect |

- The engine runs in a foreground service (`EngineService`, `isForeground=true`). Android lets foreground-service processes keep network access in Doze, so the link, the native keepalive (60 s) and live push keep working without the exemption.
- The battery-optimization exemption is therefore **not** required for the link and chat. `openBatterySettings()` stays as an optional user step (OEM battery managers can still kill apps; not covered by this test).
- Not covered yet: UDP voice / floor packets while idle, OEM "deep sleeping apps" lists, and real (not forced) Doze over hours. The battery cost of the idle keepalive is not measured yet.

---

## 9. Why `EngineRuntime` Survives a JS Reload

React Native's JS runtime (and Expo module instances such as `WtEngineModule`) are torn down and recreated during a JS reload (dev-client reload, Fast Refresh full reload, or headless JS restart), while the underlying Android OS process stays alive.

- `EngineRuntime` is a process-wide Kotlin `object` singleton holding the `EngineStateMachine`, `HandlerThread`, `LockManager`, and active listener set.
- `WtEngineModule` registers a listener with `EngineRuntime` in `OnCreate` and unregisters it in `OnDestroy` so reloaded JS runtimes never leak listeners or emit into dead bridges.
- `EngineService` interacts directly with `EngineRuntime`, never with `WtEngineModule`.
- Consequently, when JS reloads while the engine is `RUNNING`:
  - `EngineService` stays foregrounded with its existing notification.
  - Locks are not re-acquired or duplicated.
  - The newly loaded JS calls `getStatus()` and immediately observes `{ state: 'RUNNING', ... }` matching the real native state.

---

## 10. On-Device Verification Notes (Step 5a — Samsung Galaxy A16, Android 16 / SDK 36)

Verified on `SM-A165F` (`ro.build.version.release = 16`, `ro.build.version.sdk = 36`, `arm64-v8a` DEV build):

- **Microphone FGS enforcement**: Starting without `RECORD_AUDIO` fails fast with `PERMISSION_RECORD_AUDIO_DENIED` (no service, no notification). With `RECORD_AUDIO` granted, `EngineService` runs with `isForeground=true`, `foregroundId=1001`, `types=0x00000080` (`FOREGROUND_SERVICE_TYPE_MICROPHONE`).
- **Locks**: While `RUNNING`, `dumpsys power` shows one `PARTIAL_WAKE_LOCK 'wt:engine'` and `dumpsys wifi` shows one `WifiLock{wt:wifi type=4}` (`WIFI_MODE_FULL_LOW_LATENCY`) and one `Multicaster{wt:mcast}`. Double-start and JS reload preserve the single service, notification, and lock instances without duplication; stopping via JS or notification `"Stop"` removes the notification and releases all three locks.
- **Process priority (`oom_score_adj`)**: Backgrounded with engine `RUNNING`, `curProcState=4` (`oom: cur=50` immediately after Home, `cur=200` after 3 minutes). Backgrounded without the engine running, `curProcState=15` (`oom: cur=700`).
- **Swipe from Recents (`onTaskRemoved`)** (until ADR-072; since then the engine stays online): `EngineService.onTaskRemoved()` fired cleanly, emitted `STOPPED` (`reason: 'task_removed'`), removed the notification, released all locks, and stopped the service; the cached process itself remained alive in the background without crashing.
- **`POST_NOTIFICATIONS` denied**: `EngineService` still enters `RUNNING` (`isForeground=true`, `types=0x00000080`) with no crash, while Android 16 suppresses the notification from the notification shade (`importance=NONE`).

---

## 11. Protocol Port (Step 5b-1)

Step 5b-1 ports the wire packet codec (`src/core/protocol`) and the per-room floor-control state machine (`src/core/floor`) into pure Kotlin/JVM under `modules/wt-engine/android/src/main/java/com/abinath/wifitalkie/wtengine/engine/core/`:

- **`engine.core.protocol`**:
  - `ProtocolConstants.kt`: protocol magic (`0x57`), version (`1`), ports, size caps (`1200`, `21`, `32`, `16`, `1168`, `1152`, `29`, `45`), `PacketFlags`, `PacketType`, `AudioCodec`, `FloorAction`, `FloorPriority`.
  - `ProtocolTypes.kt`: `CommonHeader`, `ProtocolPacket` (`VoicePacket`, `FloorPacket`), `DecodeErrorReason` (exact 14 reason strings from TypeScript), `DecodeResult` (`Ok` / `Err`).
  - `ProtocolHelpers.kt`: `isNewer` (u32), `isNewerU16` (u16), `bytesToHex`, `hexToBytes`, `compareBytes` (unsigned), `bytesEqual`.
  - `ProtocolCodec.kt`: `encode`, `encodeVoice`, `encodeFloor`, and never-throwing `decode` (including structural `SECURE` envelope handling with 16-byte `tag`; AEAD verification and replay window arrive in step 5b-2).
- **`engine.core.floor`**:
  - `FloorTypes.kt`: `FloorTimingDefaults`, `FloorConfig`, `FloorStatus`, `FloorHolder`, `PeerFloorSeqRecord`, `FloorState`, `FloorEvent`, `FloorEffect`, `FloorTransition`.
  - `FloorReducer.kt`: pure, immutable `createInitialState(config)` and `reduce(state, event, nowMs)` matching the exact TypeScript rules (a)–(h) and canonical effect ordering.

### Contract & Purity Rules

- **TypeScript + `spec/vectors` are the contract**: `src/core/protocol`, `src/core/floor`, `spec/vectors/packets.json`, `spec/vectors/floor.json`, and `spec/vectors/floor_traces.json` define the normative behavior; Kotlin conforms to them identically.
- **No Android imports**: Nothing under `engine/core/**` may contain `import android.`; this is enforced automatically by a JVM unit test (`NoAndroidImportInEngineCoreTest`) scanning the `engine/core` source tree.
- **Pure & deterministic**: No coroutines, no timers, and no `Date`/`System` clock calls inside `engine.core.protocol` or `engine.core.floor` — time is always passed explicitly via `nowMs: Long`.

### Vector Consumption in JVM Tests

- `modules/wt-engine/android/build.gradle` registers `"$projectDir/../../../spec/vectors"` in `android.sourceSets.test.resources.srcDirs`, so JVM unit tests load `/packets.json`, `/floor.json`, and `/floor_traces.json` via `ClassLoader.getResourceAsStream(...)` independently of the current working directory.
- Tests parse JSON using `testImplementation "org.jetbrains.kotlinx:kotlinx-serialization-json:1.6.3"` via `Json.parseToJsonElement(...)` (`JsonObject`/`JsonArray`/`JsonPrimitive`), avoiding Android's `android.jar` `org.json` stub collision on the JVM test classpath without needing the Kotlin serialization compiler plugin.

### JVM / Kotlin Pitfalls Handled & Tested

| Pitfall                     | Handling in `engine.core`                                                                                                                | Explicit Test Coverage                                                                           |
| :-------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------- |
| Signed `Byte` (`-128..127`) | `compareBytes` compares `(a[i].toInt() and 0xFF)` vs `(b[i].toInt() and 0xFF)`                                                           | `0x80` vs `0x7F` unsigned tie-break in both `ProtocolHelpers` and `FloorReducer`                 |
| Unsigned `u32` fields       | Stored as `Long`, validated in `0L..0xFFFFFFFFL`, read/written big-endian with `& 0xFFL` masking                                         | Max-`u32` vectors (`4294967295`) in `packets.json` and boundary tests                            |
| Unsigned `u16` `floorSeq`   | Stored as `Int` masked to `0xFFFF`; local increments wrap via `(current + 1) and 0xFFFF`                                                 | Wraparound test `65535 -> 0` and stale-sequence checks                                           |
| RFC 1982 wraparound         | `isNewer(a, b)` masks to 32-bit unsigned and checks `diff != 0L && diff < 0x80000000L`; `isNewerU16` checks `diff != 0 && diff < 0x8000` | Exact half-space (`0x80000000L` / `0x8000`) returns `false`; `0` vs `0xFFFFFFFFL` returns `true` |
| Untrusted UDP bytes         | `ProtocolCodec.decode(bytes)` never throws on any byte array                                                                             | All 22 malformed vectors + 10,000-input seeded fuzz test + all lengths `0..64` with valid magic  |

---

## 12. Crypto Port (Step 5b-2)

Step 5b-2 ports the hot-path packet AEAD envelope, room keyring, replay protection, and ordered session record layer to pure Kotlin/JVM under `modules/wt-engine/android/src/main/java/com/abinath/wifitalkie/wtengine/engine/core/`:

- **`engine.core.crypto`**:
  - `Hkdf.kt`: RFC 5869 HKDF-SHA256 (`extract`, `expand`, `deriveKey`) using `javax.crypto.Mac` (`HmacSHA256`).
  - `Aead.kt`: AES-256-GCM `seal` / `open` using `javax.crypto.Cipher` (`AES/GCM/NoPadding`, `GCMParameterSpec(128, nonce)`), returning a sealed `AeadResult` (`Ok` / `Err`) and never leaking `AEADBadTagException`.
  - `RoomKeyring.kt`: Thread-safe `(roomId, keyEpoch u8) -> 32-byte key` store retaining at most two epochs (`current` + `previous`) using RFC 1982 mod-256 epoch comparison (`isNewerEpoch`), with `setKey`, `removeKey`, `removeRoom`, `clear`, eviction callbacks, and best-effort byte-array zeroization on removal/eviction.
  - `ReplayWindow.kt`: 64-entry sliding bitmask replay window on `u32` sequence numbers (`ReplayWindow`) and thread-safe bounded `ReplayWindowTable` (`maxEntries = 1024`, mirroring TS `src/core/crypto/replay.ts`) keyed by `(senderShortId, sessionId, type)`. Updated **only** after AEAD authentication succeeds.
  - `PacketCrypto.kt`: Subkey derivation (`"WT1/pkt" || type || roomId || keyEpoch || senderShortId || sessionId`), thread-safe bounded `SubkeyCache` (`maxEntries = 512`), 12-byte nonce (`8 zero bytes || seq u32 BE`), `needsSessionRotation(seq)` at `0xFFFFFFF0`, `sealPacket`, and full never-throwing `openPacket` receive pipeline (`ProtocolCodec.decode -> allowPlaintext gate (false by default) -> keyring lookup -> AEAD open -> replay accept -> deliver`).
- **`engine.core.session`**:
  - `SessionFrameTypes.kt` & `SessionFrames.kt`: 6-byte big-endian session frame envelope (`type u8 | version u8 (1) | length u32 BE | body`), `RECORD` (`type = 19`) encode/decode with the exact TS `SessionFrameErrorReason` strings (`BAD_LENGTH`, `FRAME_TOO_LARGE`, `BAD_VERSION`, `BAD_TYPE`, `TRAILING_BYTES`, `BAD_CERT_LEN`).
  - `SecureChannel.kt`: Thread-safe ordered AES-256-GCM record layer (`seal(message) -> frames`, `open(frame) -> Opened | Pending | Fatal(reason)`), `16,384`-byte fragment chunks with 1-byte `flag` (`0 = final`, `1 = more`), `<= 65,536`-byte reassembly buffer, 12-byte nonce (`4 zero bytes || u64 BE counter`), 6-byte frame header AAD, strict next-counter check, atomic pre-check at `RECORD_COUNTER_LIMIT = 0xFFFFFFF0` before emitting any fragment, fail-closed on any fatal error, and best-effort key zeroization on close.

### Ownership & Key Lifetime

- **Handshake stays in JS**: Ed25519 identity/cert signing and X25519 key agreement remain in TypeScript (`src/core/session`). Native only ever receives derived 32-byte directional session keys and 32-byte room keys.
- **In-memory only (ADR-012 open question preserved)**: Keys live strictly in native RAM (`RoomKeyring` set/remove per `(roomId, epoch)`). Whether native should persist room keys in Android Keystore for restart without JS remains an open question from ADR-012 and is not decided in step 5b-2.
- **No `android.*` imports**: `engine.core.crypto` and `engine.core.session` use only Kotlin stdlib, `javax.crypto.*`, and `java.security.*` (verified by `NoAndroidImportInEngineCoreTest`). No coroutines, no timers, and no system clock calls.

### JVM / Android Crypto Pitfalls Handled & Tested

| Pitfall                                                      | Handling in `engine.core`                                                                                                                                                                                                                                                                                                                                           | Explicit Verification                                                                                       |
| :----------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :---------------------------------------------------------------------------------------------------------- |
| `SecretKeySpec` rejects empty key (`ByteArray(0)`)           | `Hkdf.extract` replaces an empty salt with `ByteArray(32)` (32 zero bytes per RFC 5869 §2.2; HMAC zero-pads keys to block size anyway, producing identical bytes)                                                                                                                                                                                                   | `crypto.json` + 300 `envelope_random.json` packet subkeys                                                   |
| `AES/GCM/NoPadding` AAD, empty plaintext & exception safety  | `GCMParameterSpec(128, nonce)`, call `cipher.updateAAD(aad)` before `doFinal(...)`; encrypt returns `ciphertext \|\| tag16`; decrypt consumes `ciphertext \|\| tag16` and catches `AEADBadTagException` -> `AUTH_FAILED` / `DECRYPT_FAILED` (never exposed)                                                                                                         | `FLOOR` empty-plaintext 29-byte AAD / 45-byte wire vectors + 100 negative vectors                           |
| `Cipher` non-thread-safety & JDK GCM IV-reuse check          | Instantiate `Cipher.getInstance("AES/GCM/NoPadding")` per call (eliminates both cross-thread races and JDK/Conscrypt `InvalidAlgorithmParameterException: Cannot reuse iv for GCM encryption` when repeating deterministic test vectors). Protocol uniqueness is enforced by monotonic `seq` + rotation at `0xFFFFFFF0` and monotonic record counter `< 0xFFFFFFF0` | 4-thread × 5,000 `seal+open` concurrency test + 10,000-tuple `(subkey, nonce)` uniqueness test              |
| Signed bytes & `u32`/`u64` masking                           | `u32` stored as `Long` (`0L..0xFFFFFFFFL`), `u64` record counter stored as `Long` (`< 2^32`), explicit big-endian writes, unsigned `shortId` bytes (`>= 0x80`)                                                                                                                                                                                                      | `envelope_random.json` (includes `epoch` `0`/`255`, `shortId >= 0x80`, `seq` `0`/`0xFFFFFFF0`/`0xFFFFFFFF`) |
| Constant-time compare & zeroization limits                   | `MessageDigest.isEqual` for constant-time comparisons. Own key `ByteArray`s are zeroed (`fill(0)`) on eviction/removal/close; `SecretKeySpec` clones key bytes internally and those JVM copies cannot be zeroized from Kotlin                                                                                                                                       | `SecureChannel.close()` and `RoomKeyring` removal/eviction tests                                            |
| Desktop JDK (SunJCE) vs Android Conscrypt (`AndroidOpenSSL`) | JVM unit tests run on desktop JDK; Android devices run Conscrypt. Step 5b-2 STEP E runs all `crypto.json`, `session.json`, and `envelope_random.json` vectors on-device via `__DEV__` bridge `devRunCryptoCases` and reports active JCA providers                                                                                                                   | On-device Galaxy A16 Conscrypt run + throughput measurement                                                 |
