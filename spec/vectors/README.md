# Language-Neutral Protocol & Floor-Control Test Vectors

This directory contains the authoritative cross-platform test vectors for WifiTalkie v1. Every engine implementation — **TypeScript** (`src/core`), **Kotlin** (Android native engine), and **Swift** (future iOS native engine) — must pass 100% of these vectors without modification.

All expected hex encodings and state/effect transitions were derived independently by hand from [docs/PROTOCOL.md](../../docs/PROTOCOL.md) and [docs/DECISIONS.md](../../docs/DECISIONS.md).

---

## Files

- **`packets.json`**:
  - `valid[]`: Named `VOICE` and `FLOOR` packets with structured fields and the exact lowercase big-endian wire hex. Implementations must assert **both**:
    1. `encode(packet) == hexToBytes(hex)`
    2. `decode(hexToBytes(hex))` returns `ok` with identical fields.
  - `malformed[]`: Raw hex frames that must be rejected by `decode` without throwing, returning the exact `expectReason` error code.
- **`floor.json`**:
  - `scenarios[]`: Each scenario provides a `config` (room ID, local 8-byte short ID hex, local priority, timing parameters) and an ordered `steps[]` array.
  - Each step specifies `atMs`, `event` (`PTT_DOWN`, `PTT_UP`, `RX_FLOOR`, `RX_VOICE`, or `TICK`), `expectState`, and `expectEffects` (in canonical order).

---

## Consuming Vectors in Kotlin (Android)

1. Point the Android unit test source set in `modules/wt-engine/android/build.gradle` at the shared `spec/vectors` directory:
   ```groovy
   android {
     sourceSets {
       test.resources.srcDirs += "$projectDir/../../../spec/vectors"
     }
   }
   ```
2. In JUnit 4/5 tests (`modules/wt-engine/android/src/test/kotlin/...`), load `/packets.json` and `/floor.json` via `javaClass.getResourceAsStream("/packets.json")` and parse with `org.json` or `kotlinx.serialization`.
3. Decode hex strings to `ByteArray`, invoke `ProtocolCodec.encode(...)` / `ProtocolCodec.decode(...)` and `FloorReducer.reduce(state, event, atMs)`, and assert exact byte equality, error reasons, next state, and ordered effects.

## Consuming Vectors in Swift (iOS)

1. Expose `spec/vectors` as test resources in the Swift package / Xcode test target (or reference via `#filePath` relative path `../../../spec/vectors/`).
2. Load `packets.json` and `floor.json` with `Data(contentsOf:)` and decode with `JSONDecoder` into strongly typed `Codable` structs.
3. Run XCTest / Swift Testing parameterized loops verifying `ProtocolCodec.encode`, `ProtocolCodec.decode`, and `FloorReducer.reduce` against every case in both JSON files.

## Consuming Vectors in TypeScript (Reference)

- Loaded directly by Jest via [vectors.test.ts](../../src/core/__tests__/vectors.test.ts).
