// Records talk bursts while the engine is online (the blackbox parts of EngineRuntime.kt, ADR-045).
// Recording calls come on the engine queue; the store may be read from any thread.
import Foundation

public final class BlackboxRecorder: @unchecked Sendable {
  private static let enabledKey = "wt.blackbox"

  public let store: BlackboxStore
  private let settings: SettingsStore
  private let wallMs: () -> Int64
  private var on: Bool
  private var txSeq: [UInt32: UInt32] = [:]

  init(store: BlackboxStore, settings: SettingsStore, wallMs: @escaping () -> Int64) {
    self.store = store
    self.settings = settings
    self.wallMs = wallMs
    on = settings.int(Self.enabledKey) == 1
  }

  public var enabled: Bool { settings.int(Self.enabledKey) == 1 }

  /// Off finishes a burst being recorded; recordings already made are kept.
  func setEnabled(_ enabled: Bool) {
    settings.setInt(Self.enabledKey, enabled ? 1 : 0)
    on = enabled
    if !enabled { store.endAll(wallMs: wallMs()) }
  }

  func begin(_ d: BurstDirection, _ room: UInt32, talker: [UInt8]?) {
    guard on, let talker else { return }
    if d == .TX { txSeq[room] = 0 }
    store.begin(d, roomId: Int64(room), talkerShortId: talker, wallMs: wallMs())
  }

  func end(_ d: BurstDirection, _ room: UInt32) { store.end(d, roomId: Int64(room), wallMs: wallMs()) }

  func sent(_ room: UInt32, _ packet: [UInt8]) {
    guard on else { return }
    let seq = txSeq[room] ?? 0
    txSeq[room] = seq &+ 1
    store.packet(.TX, roomId: Int64(room), seq: seq, wallMs: wallMs(), payload: packet)
  }

  func received(_ room: UInt32, seq: UInt32, _ packet: [UInt8]) {
    if on { store.packet(.RX, roomId: Int64(room), seq: seq, wallMs: wallMs(), payload: packet) }
  }

  func offline() {
    store.endAll(wallMs: wallMs())
    txSeq = [:]
  }

  public func list() -> JsMap {
    [
      "ok": true, "totalBytes": store.totalBytes(), "maxBytes": BlackboxStore.maxTotalBytesDefault,
      "bursts": store.list().map { b -> JsMap in
        [
          "id": b.id, "direction": b.direction == .TX ? "tx" : "rx", "roomId": b.roomId,
          "talkerShortIdHex": b.talkerShortIdHex, "startMs": b.startWallMs, "durationMs": b.durationMs,
          "bytes": b.bytes,
        ]
      },
    ]
  }
}
