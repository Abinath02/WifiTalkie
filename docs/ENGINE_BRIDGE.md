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

## 5. Network & Discovery Bridge Contract (Step 5c-2a — Hex-Encoded Binary Fields)

Per ADR-023, all binary fields (`peerIdHex`, `shortIdHex`, `teamIdHex`, `keyHex`, and future handshake/record frames) cross the Expo bridge as **lowercase hexadecimal strings**. All `EngineCore` mutations execute sequentially on the `wt-engine` `HandlerThread`; snapshots are immutable value maps. Commands never throw uncaught exceptions across the bridge (returning `{ ok: false, reason }` instead).

### 5.1 Implemented Commands (Step 5c-2a)

| Command                    | Mode              | Arguments                                                                               | Return Value                     | Semantics                                                                                                                                                                                                                                                                                                                                                                    |
| :------------------------- | :---------------- | :-------------------------------------------------------------------------------------- | :------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `setLocalIdentity(params)` | Async             | `{ peerIdHex: string, shortIdHex: string, teamIdHex: string, defaultPriority: number }` | `Promise<EngineNetActionResult>` | Validates hex lengths (64/16/64) and configures local identity + `"WT1/disc"` discovery tag on `EngineCore` (retained across start/stop in `EngineRuntime`).                                                                                                                                                                                                                 |
| `setRoomKey(params)`       | Async             | `{ roomId: number, keyEpoch: number, keyHex: string }`                                  | `Promise<EngineNetActionResult>` | Installs a 32-byte room key (64 hex) in volatile memory (`RoomKeyring`); never logged, never emitted in events, never persisted to disk (ADR-022).                                                                                                                                                                                                                           |
| `removeRoomKey(params)`    | Async             | `{ roomId: number, keyEpoch?: number }`                                                 | `Promise<{ ok: true }>`          | Removes one epoch (or entire room if `keyEpoch` omitted), scrubbing key arrays and evicting cached subkeys.                                                                                                                                                                                                                                                                  |
| `startDiscovery()`         | Async             | none                                                                                    | `Promise<EngineNetActionResult>` | Requires engine `RUNNING`, local identity configured, and runtime discovery permission (`NEARBY_WIFI_DEVICES` on API 33+, `ACCESS_LOCAL_NETWORK` on API 37+). Registers `_wifitalkie._tcp` and starts NSD browsing. Failure reasons: `ENGINE_NOT_RUNNING`, `IDENTITY_NOT_SET`, `PERMISSION_NEARBY_WIFI_DENIED`, `PERMISSION_LOCAL_NETWORK_DENIED`, `DISCOVERY_START_FAILED`. |
| `stopDiscovery()`          | Async             | none                                                                                    | `Promise<{ ok: true }>`          | Unregisters NSD service, stops browsing, and unregisters all `ServiceInfoCallback` listeners (idempotent).                                                                                                                                                                                                                                                                   |
| `getNetSnapshot()`         | Sync (`Function`) | none                                                                                    | `EngineNetSnapshot`              | Returns immutable snapshot: `{ running, discoveryActive, udpPort, tcpPort, boundAddress, instanceName, schedulerWakeups, peers, floors, stats, tcpStats }`.                                                                                                                                                                                                                  |
| `devPttDown(params)`       | Async             | `{ roomId: number, priority?: number }`                                                 | `Promise<EngineNetActionResult>` | **`__DEV__`-only** (`FLAG_DEBUGGABLE` enforced natively). Triggers `EngineCore.pttDown` on the engine thread.                                                                                                                                                                                                                                                                |
| `devPttUp(params)`         | Async             | `{ roomId: number }`                                                                    | `Promise<EngineNetActionResult>` | **`__DEV__`-only** (`FLAG_DEBUGGABLE` enforced natively). Triggers `EngineCore.pttUp` on the engine thread.                                                                                                                                                                                                                                                                  |
| `devSendFloorTest(params)` | Async             | `{ roomId: number, priority?: number, holdMs?: number }`                                | `Promise<EngineNetActionResult>` | **`__DEV__`-only** (`FLAG_DEBUGGABLE` enforced natively). Triggers a brief PTT burst (`pttDown` + optional delayed `pttUp`) for single-phone UDP verification.                                                                                                                                                                                                               |

> **Deferred to Step 5c-2b (TCP handshake relay)**: `linkConnect`, `linkSendHandshakeFrame`, `linkSetSessionKeys`, `linkSendMessage`, `linkClose`, and `link_handshake_frame` / `link_message` events remain planned for 5c-2b once two-phone handshake integration is wired. In 5c-2a, `TcpLinkManager` accepts inbound TCP connections, runs `FrameAssembler(HANDSHAKE)`, enforces 16-link / 4-handshake / deadline limits, updates `tcpStats`, and emits coarse `tcp_link` events.

### 5.2 Implemented Network Events on `onEngineEvent` (Step 5c-2a)

Events are emitted from `wt-engine` `HandlerThread` (verified safe via `JNIUtils.cpp:183–234` `jsInvoker->invokeAsync`). Peer updates are throttled (`>= 250 ms`) and stats snapshots are throttled to **at most 2/sec** (`>= 500 ms` interval). Zero key bytes ever appear in any event payload.

```ts
export type EngineNetActionResult = { ok: true } | { ok: false; reason: string };

export interface EnginePeerSnapshot {
  peerIdHex: string;
  shortIdHex: string;
  ip: string;
  udpPort: number;
  tcpPort: number;
  authenticated: boolean;
  shortIdCollision: boolean;
  lastSeenMs: number;
}

export interface EngineRoomFloorSnapshot {
  roomId: number;
  status: 'IDLE' | 'TALKING' | 'RECEIVING';
  holderShortIdHex: string | null;
  priority: number | null;
}

export interface EngineNetStats {
  rxOk: number;
  rxDropped: Record<string, number>;
  txVoicePackets: number;
  txFloorPackets: number;
  txDatagramsSent: number;
  txSendErrors: number;
  txNoKeyDrops: number;
  addressMismatches: number;
  sessionRotations: number;
  peerCount: number;
  replayTableSize: number;
  subkeyCacheSize: number;
}

export interface EngineTcpStats {
  activeLinks: number;
  handshakeLinks: number;
  acceptedTotal: number;
  rejectedLinkCap: number;
  rejectedHandshakeCap: number;
  closedFatal: number;
  closedTimeout: number;
  framesAssembled: number;
}

export interface EngineNetSnapshot {
  running: boolean;
  discoveryActive: boolean;
  udpPort: number;
  tcpPort: number;
  boundAddress: string | null;
  instanceName: string | null;
  schedulerWakeups: number;
  peers: EnginePeerSnapshot[];
  floors: EngineRoomFloorSnapshot[];
  stats: EngineNetStats;
  tcpStats: EngineTcpStats;
}

export type NetEngineEventPayload =
  | {
      type: 'peers';
      peers: EnginePeerSnapshot[];
      tsMs: number;
    }
  | {
      type: 'floor';
      roomId: number;
      status: 'IDLE' | 'TALKING' | 'RECEIVING';
      holderShortIdHex: string | null;
      priority: number | null;
      tsMs: number;
    }
  | {
      type: 'stats';
      stats: EngineNetStats;
      tcpStats: EngineTcpStats;
      schedulerWakeups: number;
      tsMs: number;
    }
  | {
      type: 'tcp_link';
      action: 'accepted' | 'closed' | 'rejected';
      linkId: string;
      reason?: string;
      tsMs: number;
    };
```
