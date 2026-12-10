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

## 5. Network, Discovery & Link Bridge Contract (Steps 5c-2a & 5c-2b — Hex-Encoded Binary Fields)

Per ADR-023, all binary fields (`peerIdHex`, `shortIdHex`, `teamIdHex`, `keyHex`, `sendKeyHex`, `recvKeyHex`, `frameHex`, `messageHex`) cross the Expo bridge as **lowercase hexadecimal strings**. All `EngineCore` mutations execute sequentially on the `wt-engine` `HandlerThread`; snapshots are immutable value maps. Commands never throw uncaught exceptions across the bridge (returning `{ ok: false, reason }` instead). **Secret keys (`keyHex`, `sendKeyHex`, `recvKeyHex`) are never logged, emitted in events, stored in Zustand, or included in error messages.**

### 5.1 Implemented Commands (Steps 5c-2a & 5c-2b)

| Command                          | Mode              | Arguments                                                                                                          | Return Value                       | Semantics                                                                                                                                                                                                                                                                                                                                                                    |
| :------------------------------- | :---------------- | :----------------------------------------------------------------------------------------------------------------- | :--------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `setLocalIdentity(params)`       | Async             | `{ peerIdHex: string, shortIdHex?: string, teamIdHex: string, defaultPriority: number }` (`priority` alias ok)     | `Promise<EngineNetActionResult>`   | Validates hex lengths (`peerIdHex` 64, `teamIdHex` 64; `shortIdHex` optional and defaults to `peerIdHex.slice(0, 16)`) and configures local identity + `"WT1/disc"` discovery tag + default floor priority on `EngineCore` (retained across start/stop in `EngineRuntime`).                                                                                                  |
| `setRoomKey(params)`             | Async             | `{ roomId: number, keyEpoch: number, keyHex: string }`                                                             | `Promise<EngineNetActionResult>`   | Installs a 32-byte room key (64 hex) in volatile memory (`RoomKeyring`); never logged, never emitted in events, never persisted to disk (ADR-022).                                                                                                                                                                                                                           |
| `removeRoomKey(params)`          | Async             | `{ roomId: number, keyEpoch?: number }`                                                                            | `Promise<{ ok: true }>`            | Removes one epoch (or entire room if `keyEpoch` omitted), scrubbing key arrays and evicting cached subkeys.                                                                                                                                                                                                                                                                  |
| `startDiscovery()`               | Async             | none                                                                                                               | `Promise<EngineNetActionResult>`   | Requires engine `RUNNING`, local identity configured, and runtime discovery permission (`NEARBY_WIFI_DEVICES` on API 33+, `ACCESS_LOCAL_NETWORK` on API 37+). Registers `_wifitalkie._tcp` and starts NSD browsing. Failure reasons: `ENGINE_NOT_RUNNING`, `IDENTITY_NOT_SET`, `PERMISSION_NEARBY_WIFI_DENIED`, `PERMISSION_LOCAL_NETWORK_DENIED`, `DISCOVERY_START_FAILED`. |
| `stopDiscovery()`                | Async             | none                                                                                                               | `Promise<{ ok: true }>`            | Unregisters NSD service, stops browsing, and unregisters all `ServiceInfoCallback` listeners (idempotent).                                                                                                                                                                                                                                                                   |
| `connectLink(params)`            | Async             | `{ peerIdHex: string }`                                                                                            | `Promise<EngineConnectLinkResult>` | Opens an outbound TCP link to the discovered peer's `(ip, tcpPort)` (bound to Wi-Fi `Network` when available, 5 s connect timeout). Returns `{ ok: true, linkId }` or `{ ok: false, reason }` (`ENGINE_NOT_RUNNING`, `PEER_NOT_FOUND`, `LINK_CAP_REACHED`, `HANDSHAKE_CAP_REACHED`, `CONNECT_FAILED`, `INVALID_PEER_ID`). Emits `linkOpened` on connection.                  |
| `sendHandshakeFrame(params)`     | Async             | `{ linkId: string, frameHex: string }`                                                                             | `Promise<EngineNetActionResult>`   | Relays a raw handshake frame (`HS1`/`HS2`/`HS3`, types 16–18) verbatim onto the link's bounded write queue while the link is in `HANDSHAKE`. Reasons: `LINK_NOT_FOUND`, `INVALID_PHASE`, `INVALID_FRAME`, `WRITE_QUEUE_FULL`.                                                                                                                                                |
| `setSessionKeys(params)`         | Async             | `{ linkId: string, role: 'initiator' \| 'responder', sendKeyHex: string, recvKeyHex: string, peerIdHex?: string }` | `Promise<EngineNetActionResult>`   | Installs 32-byte `SecureChannel` keys **once** while the link is in `HANDSHAKE` and transitions the link to `ESTABLISHED` (type 19 `RECORD` only). Enforces one established link per authenticated `peerIdHex` (duplicate closes the newer link with `DUPLICATE_LINK`). Emits `linkEstablished`. Key arrays scrubbed immediately after handoff / on close.                   |
| `sendMessage(params)`            | Async             | `{ linkId: string, messageHex: string }`                                                                           | `Promise<EngineNetActionResult>`   | Seals an application payload (**max 4,096 bytes** in Step 5c-2b) via `SecureChannel.seal` and enqueues the resulting `RECORD` frame(s) onto the link's bounded write queue. Reasons: `LINK_NOT_FOUND`, `INVALID_PHASE`, `MESSAGE_TOO_LARGE`, `INVALID_HEX`, `WRITE_QUEUE_FULL`, `CHANNEL_CLOSED`.                                                                            |
| `closeLink(params)`              | Async             | `{ linkId: string, reason?: string }`                                                                              | `Promise<{ ok: true }>`            | Closes the TCP socket, scrubs `SecureChannel` keys, and emits `linkClosed` (idempotent).                                                                                                                                                                                                                                                                                     |
| `setPeerAuthenticated(params)`   | Async             | `{ peerIdHex: string, authenticated: boolean }`                                                                    | `Promise<EngineNetActionResult>`   | Marks a discovered peer authenticated/unauthenticated in `PeerTable` (preserved across discovery refreshes) and emits updated `peers`.                                                                                                                                                                                                                                       |
| `getNetSnapshot()`               | Sync (`Function`) | none                                                                                                               | `EngineNetSnapshot`                | Returns immutable snapshot: `{ running, discoveryActive, udpPort, tcpPort, boundAddress, instanceName, schedulerWakeups, peers, floors, voiceRxStats, stats, tcpStats }`.                                                                                                                                                                                                    |
| `devPttDown(params)`             | Async             | `{ roomId: number, priority?: number }`                                                                            | `Promise<EngineNetActionResult>`   | **`__DEV__`-only** (`FLAG_DEBUGGABLE` enforced natively). Triggers `EngineCore.pttDown` on the engine thread.                                                                                                                                                                                                                                                                |
| `devPttUp(params)`               | Async             | `{ roomId: number }`                                                                                               | `Promise<EngineNetActionResult>`   | **`__DEV__`-only** (`FLAG_DEBUGGABLE` enforced natively). Stops any active synthetic voice ticker for `roomId` and triggers `EngineCore.pttUp`.                                                                                                                                                                                                                              |
| `devStartSyntheticVoice(params)` | Async             | `{ roomId: number }`                                                                                               | `Promise<EngineNetActionResult>`   | **`__DEV__`-only** (`FLAG_DEBUGGABLE` enforced natively). Starts a `20 ms` synthetic 60-byte `VOICE` frame generator for `roomId` while local device is `TALKING`.                                                                                                                                                                                                           |
| `devStopSyntheticVoice(params)`  | Async             | `{ roomId: number }`                                                                                               | `Promise<{ ok: true }>`            | **`__DEV__`-only** (`FLAG_DEBUGGABLE` enforced natively). Stops the synthetic voice generator for `roomId` (idempotent).                                                                                                                                                                                                                                                     |
| `devSendFloorTest(params)`       | Async             | `{ roomId: number, priority?: number, holdMs?: number }`                                                           | `Promise<EngineNetActionResult>`   | **`__DEV__`-only** (`FLAG_DEBUGGABLE` enforced natively). Triggers a brief PTT burst (`pttDown` + optional delayed `pttUp`) for UDP verification.                                                                                                                                                                                                                            |

### 5.2 Implemented Network & Link Events on `onEngineEvent` (Steps 5c-2a & 5c-2b)

Events are emitted from `wt-engine` `HandlerThread` (verified safe via `JNIUtils.cpp:183–234` `jsInvoker->invokeAsync`). Peer updates are throttled (`>= 250 ms`) and stats snapshots are throttled to **at most 2/sec** (`>= 500 ms` interval). Link lifecycle/handshake/message events are emitted immediately without throttling. Zero key bytes ever appear in any event payload.

```ts
export type EngineNetActionResult = { ok: true } | { ok: false; reason: string };

export type EngineConnectLinkResult = { ok: true; linkId: string } | { ok: false; reason: string };

export type EngineLinkRole = 'initiator' | 'responder';

export interface EnginePeerSnapshot {
  peerIdHex: string;
  shortIdHex: string;
  ip: string;
  udpPort: number;
  tcpPort: number;
  authenticated: boolean;
  nsdPresent: boolean;
  linkOpen: boolean;
  shortIdCollision: boolean;
  lastSeenMs: number;
}

export interface EngineRoomFloorSnapshot {
  roomId: number;
  status: 'IDLE' | 'TALKING' | 'RECEIVING';
  holderShortIdHex: string | null;
  priority: number | null;
}

export interface EngineVoiceRxSenderStats {
  roomId: number;
  senderShortIdHex: string;
  framesReceived: number;
  seqGaps: number;
  interArrivalMeanMs: number;
  interArrivalP95Ms: number;
  interArrivalMaxMs: number;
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
  establishedLinks: number;
  acceptedTotal: number;
  outboundTotal: number;
  rejectedLinkCap: number;
  rejectedHandshakeCap: number;
  duplicateLinksClosed: number;
  closedFatal: number;
  closedTimeout: number;
  framesAssembled: number;
  messagesSent: number;
  messagesReceived: number;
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
  voiceRxStats: EngineVoiceRxSenderStats[];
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
      event?: 'floor_lost' | 'busy' | 'idle' | 'state';
      tsMs: number;
    }
  | {
      type: 'stats';
      stats: EngineNetStats;
      tcpStats: EngineTcpStats;
      voiceRxStats: EngineVoiceRxSenderStats[];
      voiceTxStats?: EngineVoiceTxStats;
      voiceRxAccounting?: EngineVoiceRxAccounting;
      schedulerWakeups: number;
      tsMs: number;
    }
  | {
      type: 'networkChanged';
      available: boolean;
      boundAddress: string | null;
      tsMs: number;
    }
  | {
      type: 'tcp_link';
      action: 'accepted' | 'closed' | 'rejected';
      linkId: string;
      reason?: string;
      tsMs: number;
    }
  | {
      type: 'linkOpened';
      linkId: string;
      role: EngineLinkRole;
      claimedPeerIdHex?: string;
      tsMs: number;
    }
  | {
      type: 'linkHandshakeFrame';
      linkId: string;
      frameHex: string;
      tsMs: number;
    }
  | {
      type: 'linkEstablished';
      linkId: string;
      peerIdHex?: string;
      tsMs: number;
    }
  | {
      type: 'linkMessage';
      linkId: string;
      messageHex: string;
      tsMs: number;
    }
  | {
      type: 'linkClosed';
      linkId: string;
      reason: string;
      tsMs: number;
    };
```
