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
