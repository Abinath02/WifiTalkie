// Swift twin of engine/core/floor/FloorTypes.kt and FloorSeqStore.kt.

public enum FloorTimingDefaults {
  public static let heartbeatIntervalMs: Int64 = 500
  public static let watchdogMs: Int64 = 1500
  public static let contentionWindowMs: Int64 = 200
  public static let maxTalkMs: Int64 = 60000
  public static let startStopRepeat = 3
  public static let heartbeatRepeat = 1
  public static let defaultLocalPriority = FloorPriority.normal
}

public struct FloorConfig: Equatable, Sendable {
  public var roomId: UInt32
  public var localShortId: [UInt8]
  public var localPriority: UInt8
  public var heartbeatIntervalMs: Int64
  public var watchdogMs: Int64
  public var contentionWindowMs: Int64
  public var maxTalkMs: Int64

  public init(
    roomId: UInt32, localShortId: [UInt8], localPriority: UInt8 = FloorTimingDefaults.defaultLocalPriority,
    heartbeatIntervalMs: Int64 = FloorTimingDefaults.heartbeatIntervalMs,
    watchdogMs: Int64 = FloorTimingDefaults.watchdogMs,
    contentionWindowMs: Int64 = FloorTimingDefaults.contentionWindowMs,
    maxTalkMs: Int64 = FloorTimingDefaults.maxTalkMs
  ) {
    self.roomId = roomId
    self.localShortId = localShortId
    self.localPriority = localPriority
    self.heartbeatIntervalMs = heartbeatIntervalMs
    self.watchdogMs = watchdogMs
    self.contentionWindowMs = contentionWindowMs
    self.maxTalkMs = maxTalkMs
  }
}

public enum FloorStatus: String, Equatable, Sendable {
  case IDLE
  case TALKING
  case RECEIVING
}

public struct FloorHolder: Equatable, Sendable {
  public var shortId: [UInt8]
  public var priority: UInt8
  public var floorSeq: UInt16?
  public var lastHeardMs: Int64
  public var startedMs: Int64

  public init(shortId: [UInt8], priority: UInt8, floorSeq: UInt16?, lastHeardMs: Int64, startedMs: Int64) {
    self.shortId = shortId
    self.priority = priority
    self.floorSeq = floorSeq
    self.lastHeardMs = lastHeardMs
    self.startedMs = startedMs
  }
}

public struct PeerFloorSeqRecord: Equatable, Sendable {
  public var floorSeq: UInt16
  public var ended: Bool

  public init(floorSeq: UInt16, ended: Bool) {
    self.floorSeq = floorSeq
    self.ended = ended
  }
}

public struct FloorState: Equatable, Sendable {
  public var status: FloorStatus
  public var holder: FloorHolder?
  public var localFloorSeq: UInt16
  public var lastHeartbeatSentMs: Int64?
  public var peerLastFloorSeq: [String: PeerFloorSeqRecord]
  public var config: FloorConfig
}

public enum FloorEvent: Equatable, Sendable {
  case pttDown(priority: UInt8? = nil)
  case pttUp
  case rxFloor(FloorPacket)
  case rxVoice(senderShortId: [UInt8], floorSeq: UInt16? = nil)
  case tick
}

public enum FloorEffect: Equatable, Sendable {
  case sendFloor(action: UInt8, priority: UInt8, floorSeq: UInt16, repeat: Int)
  case startCapture
  case stopCapture
  case startPlayback(holder: [UInt8])
  case stopPlayback
  case emitBusy(holder: [UInt8])
  case emitFloorLost(winner: [UInt8])
  case emitIdle
}

public struct FloorTransition: Equatable, Sendable {
  public var state: FloorState
  public var effects: [FloorEffect]
}

/// Remembers the last sent floorSeq per (shortId, room) across engine restarts (ADR-037).
public protocol FloorSeqStore: AnyObject {
  func load(shortIdHex: String, roomId: UInt32) -> UInt16?
  func save(shortIdHex: String, roomId: UInt32, floorSeq: UInt16)
}

public enum FloorSeqSeed {
  /// Skipped ahead on every engine start, covering a save that never reached disk.
  public static let restartGap: UInt16 = 16

  /// First local floorSeq for a room: 0 when unknown, else saved + gap (u16 wrap).
  public static func seed(for saved: UInt16?) -> UInt16 {
    guard let saved else { return 0 }
    return saved &+ restartGap
  }
}
