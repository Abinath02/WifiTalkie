# WifiTalkie Architecture Decision Log

Running record of significant architectural, tooling, and platform decisions.

---

## ADR-001: Serverless Local Wi-Fi / Hotspot Peer-to-Peer Model

- **Date**: 2026-12-02
- **Status**: Accepted
- **Decision**: WifiTalkie operates completely offline over local Wi-Fi or mobile hotspots with no central server, no PHP/MySQL backend, and no internet requirement.
- **Rationale**: Field teams must communicate reliably in disconnected environments with zero external infrastructure.

## ADR-002: Android First with Platform-Neutral Core for Future iOS Parity

- **Date**: 2026-12-02
- **Status**: Accepted
- **Decision**: Deliver Android first (`com.abinath.wifitalkie`), while designing the wire protocol, floor control, sync, identity, and room logic in pure platform-neutral TypeScript (`src/core`) so a future iOS implementation speaks the exact same wire protocol.
- **Enforcement**: ESLint `no-restricted-imports` forbids importing `react-native`, `expo`, `expo-*`, `@expo/*`, or `modules/wt-engine` inside `src/core/**`.

## ADR-003: Strict JS/TS vs. Native Engine Boundary

- **Date**: 2026-12-02
- **Status**: Accepted
- **Decision**:
  - **JS/TS** owns UI, Zustand state, protocol logic, sync, identity, and room management.
  - **Native engine (`modules/wt-engine`, Kotlin on Android, Swift later on iOS)** owns Android Foreground Service, peer discovery, UDP/TCP sockets, microphone capture, Opus encode/decode, jitter buffer, and audio playback.
  - **Bridge rule**: Raw audio frames NEVER cross the JS bridge. Only coarse control commands (e.g., `startTalking`) and throttled events (e.g., peer talking state, audio levels at `<= 15 Hz`, periodic stats) cross the bridge.
- **Rationale**: Real-time PTT audio and local UDP/multicast networking cannot tolerate JS thread scheduling jitter or bridge serialization overhead.

## ADR-004: Expo SDK 58 with Development Builds (`expo-dev-client`) and CNG

- **Date**: 2026-12-02
- **Status**: Accepted
- **Decision**: Use Expo SDK 58 (`expo ~58.1.0`, React Native `0.88.1`, React `19.3.0`, TypeScript strict mode, New Architecture + Hermes defaults) with `expo-dev-client` (not Expo Go) and Continuous Native Generation (CNG), keeping generated `android/` and `ios/` folders gitignored.
- **Rationale**: Custom native Kotlin code in `modules/wt-engine` requires a development build. CNG avoids maintaining hand-edited boilerplate native project files across SDK upgrades.

## ADR-005: Local Expo Module (`modules/wt-engine`) via Expo Modules API

- **Date**: 2026-12-02
- **Status**: Accepted
- **Decision**: Implement the native engine as a local Expo module at `modules/wt-engine` targeting `platforms: ["android"]` for now, wrapped behind `src/services/engine.ts`. Start with a minimal stub (`ping(): string` returning `"pong"` and `onEngineEvent` test payload) to validate autolinking, Kotlin compilation, and event delivery before implementing networking or audio.
- **Rationale**: Expo Modules API provides first-class Kotlin DSL, automatic JSI bindings, typed `NativeModule` event emission, and zero-config autolinking with CNG.

## ADR-006: Navigation, State Management, and Dark-First Tactical Theme

- **Date**: 2026-12-02
- **Status**: Accepted
- **Decision**:
  - Use `@react-navigation/native` + `@react-navigation/bottom-tabs` for the 4-tab skeleton (`Channels`, `Chat`, `Members`, `Settings`) housed inside `src/ui/` to keep folder ownership clean (`src/core`, `src/ui`, `src/services`, `src/data`, `src/state`).
  - Use `zustand` for client state stores in `src/state/`.
  - Establish a centralized dark-first tactical theme in `src/ui/theme/index.ts` (dark charcoal surfaces, cyan/emerald accents, amber warnings, red SOS alerts).

## ADR-007: Minimal Incremental Android Permissions

- **Date**: 2026-12-02
- **Status**: Accepted
- **Decision**: Declare only `INTERNET`, `ACCESS_NETWORK_STATE`, `ACCESS_WIFI_STATE`, and `CHANGE_WIFI_MULTICAST_STATE` in `app.json` during the foundation phase. Permissions for microphone, foreground service, and notifications will be added strictly in the milestones that implement those features.
- **Rationale**: Least-privilege posture and transparent permission diffs per milestone.

## ADR-008: Quality Tooling (ESLint 9 Flat Config, Prettier, Jest + RNTL)

- **Date**: 2026-12-02
- **Status**: Accepted
- **Decision**: Standardize on ESLint 9 flat config (`eslint-config-expo/flat` + `eslint-config-prettier`), Prettier, strict TypeScript (`tsc --noEmit`), and Jest (`jest-expo`) + `@testing-library/react-native` v14.
