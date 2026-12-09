# WifiTalkie Native Engine Bridge Contract (`WtEngine`)

This document specifies the typed JS <-> Kotlin bridge contract exposed by Expo module `WtEngine` (`modules/wt-engine`).

## 1. Bridge Design Rules

1. **Coarse control commands only**: JS sends lifecycle commands (`start`, `stop`, `getStatus`, `openBatterySettings`, `ping`) and (in later steps) room/PTT state transitions.
2. **Audio never crosses the bridge**: PCM/Opus frames and high-rate UDP packets stay inside the native engine; JS never reads or writes audio samples over JSI/RN bridge.
3. **Events are coarse and throttled**: Only lifecycle transitions, errors, and (in later steps) throttled status/telemetry snapshots cross `onEngineEvent`.
4. **Never-throwing JS wrapper**: `src/services/engine.ts` wraps every native call so UI/state callers receive typed `{ ok: false, reason }` or safe fallback status instead of uncaught native exceptions.

---

## 2. Types

```ts
export type EngineLifecycleState = 'STOPPED' | 'STARTING' | 'RUNNING' | 'STOPPING';

export type EngineStartFailureReason =
  | 'PERMISSION_RECORD_AUDIO_DENIED'
  | 'START_NOT_ALLOWED'
  | 'SERVICE_START_FAILED'
  | 'BRIDGE_UNAVAILABLE'
  | 'BRIDGE_ERROR';

export interface EnginePermissionsStatus {
  recordAudio: boolean;
  postNotifications: boolean;
}

export interface EngineStatus {
  state: EngineLifecycleState;
  sinceMs: number;
  permissions: EnginePermissionsStatus;
  batteryOptimizationIgnored: boolean;
  sdkInt: number;
}

export interface EngineStartOptions {
  notificationTitle?: string;
  notificationText?: string;
}

export type EngineStartResult = { ok: true } | { ok: false; reason: EngineStartFailureReason };

export interface EngineStopResult {
  ok: true;
}
```

---

## 3. Commands

| Command                  | Mode                    | Arguments                                                                        | Return Value                      | Semantics                                                                                                                                                                                                                                                                                                                                                                    |
| :----------------------- | :---------------------- | :------------------------------------------------------------------------------- | :-------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ping()`                 | Sync (`Function`)       | none                                                                             | `string` (`"pong"`)               | Bridge connectivity smoke test. Also emits a `ping_ack` event on `onEngineEvent`. Retained from initial skeleton.                                                                                                                                                                                                                                                            |
| `getStatus()`            | Sync (`Function`)       | none                                                                             | `EngineStatus`                    | Reads live native state from `EngineRuntime`, current runtime permission status (`RECORD_AUDIO`, `POST_NOTIFICATIONS` — always `true` on API < 33), `PowerManager.isIgnoringBatteryOptimizations`, and `Build.VERSION.SDK_INT`.                                                                                                                                              |
| `start(options?)`        | Async (`AsyncFunction`) | `options?: EngineStartOptions \| null` (`notificationTitle`, `notificationText`) | `Promise<EngineStartResult>`      | Checks `RECORD_AUDIO` first (`PERMISSION_RECORD_AUDIO_DENIED` if missing). If already `RUNNING`, returns `{ ok: true }` (idempotent). Starts `EngineService` via `ContextCompat.startForegroundService`, awaits `RUNNING` (or failure -> `STOPPED`), and resolves `{ ok: true }` or `{ ok: false, reason }`.                                                                 |
| `stop()`                 | Async (`AsyncFunction`) | none                                                                             | `Promise<EngineStopResult>`       | Idempotent. If already `STOPPED`, returns `{ ok: true }`. Requests clean service/lock/thread teardown and resolves `{ ok: true }` once `STOPPED`.                                                                                                                                                                                                                            |
| `openBatterySettings()`  | Sync (`Function`)       | none                                                                             | `boolean`                         | Launches `Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS` (`FLAG_ACTIVITY_NEW_TASK`). Requires no manifest permission. Returns `true` if started, `false` if no handler activity exists or launch fails.                                                                                                                                                               |
| `devRunCryptoCases(req)` | Async (`AsyncFunction`) | `DevCryptoCasesRequest` (plain hex vector cases + `runBenchmarks`)               | `Promise<DevCryptoCasesResponse>` | **`__DEV__`-only self-test** (rejected natively when `FLAG_DEBUGGABLE` is unset). Runs pure `engine.core.crypto` and `engine.core.session` cases on Android's JCA providers (Conscrypt), returns per-case `{ id, passed, actualHex, reason? }`, active provider names/versions, and optional throughput metrics. Accesses zero stored app keys and never carries live audio. |

### `start()` Failure Reasons

| Reason                           | Meaning                                                                                                                                                          |
| :------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PERMISSION_RECORD_AUDIO_DENIED` | `RECORD_AUDIO` was not granted when `start()` was called (or `SecurityException` rejected microphone FGS). No service is left running.                           |
| `START_NOT_ALLOWED`              | Android threw `ForegroundServiceStartNotAllowedException` (API 31+ background FGS restriction). State returns to `STOPPED`.                                      |
| `SERVICE_START_FAILED`           | Unexpected error starting `EngineService`, calling `startForeground()`, or startup timed out (`5,000 ms`) before entering `RUNNING`. State returns to `STOPPED`. |
| `BRIDGE_UNAVAILABLE`             | JS-only fallback when native `WtEngine` module is unavailable (e.g., non-Android platform or unlinked build).                                                    |
| `BRIDGE_ERROR`                   | JS-only fallback if a native bridge invocation throws unexpectedly.                                                                                              |

---

## 4. Events (`onEngineEvent`)

All events are emitted on the single Expo event channel `"onEngineEvent"` as a discriminated union keyed by `type`:

```ts
export type EngineEventPayload =
  | {
      type: 'ping_ack';
      message: string;
      platform: 'android' | 'ios' | 'web';
      timestampMs: number;
    }
  | {
      type: 'state';
      state: EngineLifecycleState;
      reason?: string;
      tsMs: number;
    }
  | {
      type: 'error';
      code: string;
      message: string;
      tsMs: number;
    };
```

### Event Semantics

- **`ping_ack`**: Emitted by `ping()`. Unchanged from the initial bridge skeleton so existing diagnostics and tests stay compatible.
- **`state`**: Emitted on every valid state-machine transition (`STOPPED -> STARTING -> RUNNING -> STOPPING -> STOPPED`, or `STARTING -> STOPPED`). Optional `reason` explains non-nominal transitions (e.g., `"notification_stop"`, `"task_removed"`, `"service_destroyed"`, or an `EngineStartFailureReason`). `tsMs` is `System.currentTimeMillis()`.
- **`error`**: Emitted whenever an engine error occurs (e.g., `PERMISSION_RECORD_AUDIO_DENIED`, `START_NOT_ALLOWED`, `SERVICE_START_FAILED`), accompanied by a concise non-sensitive `message` and `tsMs`.

---

## 5. Proposed 5c-2 Network & Link Bridge Extensions (Design Only — Not Implemented in 5c-1)

The commands and events below extend `WtEngine` in step 5c-2 to wire `EngineCore` (`docs/ENGINE_NET.md`) to real Android NSD, UDP, and TCP sockets.

> **Binary payload encoding note**: Whether binary fields (`key`, `frame`, `message`, `sendKey`, `recvKey`) cross the Expo Modules bridge natively as `Uint8Array <-> ByteArray` or as hex/base64 strings is **to be verified against the installed `expo-modules-core` in 5c-2** (`BytesPayload` placeholder below).

### 5.1 Proposed Commands (5c-2)

| Command                          | Mode  | Arguments                                                                                                               | Return Value                                                             | Semantics                                                                                                                                                                                         |
| :------------------------------- | :---- | :---------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `setLocalIdentity(params)`       | Async | `{ peerIdHex: string, shortIdHex: string, teamIdHex: string, defaultPriority: number }`                                 | `Promise<{ ok: true } \| { ok: false, reason: string }>`                 | Configures local identity, derived 8-byte `"WT1/disc"` discovery tag, and default floor priority inside `EngineCore`.                                                                             |
| `setRoomKey(params)`             | Async | `{ roomId: number, keyEpoch: number, key: BytesPayload }`                                                               | `Promise<{ ok: true } \| { ok: false, reason: string }>`                 | Installs a 32-byte room key in native memory (`RoomKeyring`); never persisted to disk (ADR-022).                                                                                                  |
| `removeRoomKey(params)`          | Async | `{ roomId: number, keyEpoch?: number }`                                                                                 | `Promise<{ ok: true }>`                                                  | Removes one epoch (or the entire room if `keyEpoch` omitted) and zeroes key arrays + evicts cached subkeys.                                                                                       |
| `startDiscovery()`               | Async | none                                                                                                                    | `Promise<{ ok: true } \| { ok: false, reason: string }>`                 | Starts NSD registration (`_wifitalkie._tcp`) and peer browsing on the active Wi-Fi network.                                                                                                       |
| `stopDiscovery()`                | Async | none                                                                                                                    | `Promise<{ ok: true }>`                                                  | Stops NSD registration and browsing (idempotent).                                                                                                                                                 |
| `devPttDown(params)`             | Async | `{ roomId: number, priority?: number }`                                                                                 | `Promise<{ ok: true } \| { ok: false, reason: string }>`                 | **`__DEV__`-only** hook for 5c-2 two-phone floor/UDP verification before audio capture exists in 5d.                                                                                              |
| `devPttUp(params)`               | Async | `{ roomId: number }`                                                                                                    | `Promise<{ ok: true }>`                                                  | **`__DEV__`-only** release counterpart to `devPttDown`.                                                                                                                                           |
| `linkConnect(params)`            | Async | `{ ip: string, tcpPort: number, expectedPeerIdHex?: string }`                                                           | `Promise<{ ok: true, linkId: string } \| { ok: false, reason: string }>` | Opens an outbound TCP link in `HANDSHAKE` phase (respects max 16 total / 4 handshake caps).                                                                                                       |
| `linkSendHandshakeFrame(params)` | Async | `{ linkId: string, frame: BytesPayload }`                                                                               | `Promise<{ ok: true } \| { ok: false, reason: string }>`                 | Sends an `HS1`, `HS2`, or `HS3` wire frame over a link currently in `HANDSHAKE` phase.                                                                                                            |
| `linkSetSessionKeys(params)`     | Async | `{ linkId: string, role: 'initiator' \| 'responder', peerIdHex: string, sendKey: BytesPayload, recvKey: BytesPayload }` | `Promise<{ ok: true } \| { ok: false, reason: string }>`                 | Installs derived 32-byte session keys on the link, constructs native `SecureChannel`, switches `FrameAssembler` to `ESTABLISHED`, and marks `peerIdHex` as `authenticated = true` in `PeerTable`. |
| `linkSendMessage(params)`        | Async | `{ linkId: string, message: BytesPayload }`                                                                             | `Promise<{ ok: true } \| { ok: false, reason: string }>`                 | Seals an application message (`<= 65,536 B`) via `SecureChannel.seal` and writes resulting `RECORD` frames to the TCP socket.                                                                     |
| `linkClose(params)`              | Async | `{ linkId: string, reason?: string }`                                                                                   | `Promise<{ ok: true }>`                                                  | Closes the TCP socket, closes/zeroes `SecureChannel`, and releases buffers (idempotent).                                                                                                          |

### 5.2 Proposed Events on `onEngineEvent` (5c-2)

```ts
export type ProposedNetEngineEventPayload =
  | {
      type: 'peer_changed';
      peers: Array<{
        peerIdHex: string;
        shortIdHex: string;
        ip: string;
        udpPort: number;
        tcpPort: number;
        authenticated: boolean;
        shortIdCollision: boolean;
        lastSeenMs: number;
      }>;
      tsMs: number;
    }
  | {
      type: 'floor_changed';
      roomId: number;
      status: 'IDLE' | 'TALKING' | 'RECEIVING';
      holderShortIdHex: string | null;
      priority: number | null;
      tsMs: number;
    }
  | {
      type: 'engine_stats';
      rxOk: number;
      rxDropped: Record<string, number>;
      txByType: { voice: number; floor: number };
      txSendErrors: number;
      addressMismatches: number;
      sessionRotations: number;
      peerCount: number;
      tsMs: number;
    }
  | {
      type: 'link_accepted';
      linkId: string;
      remoteIp: string;
      remotePort: number;
      tsMs: number;
    }
  | {
      type: 'link_handshake_frame';
      linkId: string;
      frame: BytesPayload;
      tsMs: number;
    }
  | {
      type: 'link_message';
      linkId: string;
      message: BytesPayload;
      tsMs: number;
    }
  | {
      type: 'link_closed';
      linkId: string;
      reason: string;
      tsMs: number;
    };
```
