// Swift twin of engine/core/protocol/ProtocolTypes.kt. Byte arrays are [UInt8] (value types),
// so equality is synthesized instead of the Kotlin contentEquals overrides.

public struct CommonHeader: Equatable, Sendable {
  public var flags: UInt8
  public var senderShortId: [UInt8]
  public var roomId: UInt32
  public var keyEpoch: UInt8
  public var sessionId: UInt32

  public init(flags: UInt8, senderShortId: [UInt8], roomId: UInt32, keyEpoch: UInt8, sessionId: UInt32) {
    self.flags = flags
    self.senderShortId = senderShortId
    self.roomId = roomId
    self.keyEpoch = keyEpoch
    self.sessionId = sessionId
  }
}

public struct VoicePacket: Equatable, Sendable {
  public var header: CommonHeader
  public var seq: UInt32
  public var timestamp: UInt32
  public var codec: UInt8
  public var payload: [UInt8]
  public var secure: Bool
  public var tag: [UInt8]?

  public init(
    header: CommonHeader, seq: UInt32, timestamp: UInt32, codec: UInt8, payload: [UInt8],
    secure: Bool = false, tag: [UInt8]? = nil
  ) {
    self.header = header
    self.seq = seq
    self.timestamp = timestamp
    self.codec = codec
    self.payload = payload
    self.secure = secure
    self.tag = tag
  }
}

public struct FloorPacket: Equatable, Sendable {
  public var header: CommonHeader
  public var action: UInt8
  public var priority: UInt8
  public var floorSeq: UInt16
  public var seq: UInt32
  public var secure: Bool
  public var tag: [UInt8]?

  public init(
    header: CommonHeader, action: UInt8, priority: UInt8, floorSeq: UInt16, seq: UInt32,
    secure: Bool = false, tag: [UInt8]? = nil
  ) {
    self.header = header
    self.action = action
    self.priority = priority
    self.floorSeq = floorSeq
    self.seq = seq
    self.secure = secure
    self.tag = tag
  }
}

public enum ProtocolPacket: Equatable, Sendable {
  case voice(VoicePacket)
  case floor(FloorPacket)

  public var type: UInt8 {
    switch self {
    case .voice: return PacketType.voice
    case .floor: return PacketType.floor
    }
  }

  public var header: CommonHeader {
    switch self {
    case .voice(let p): return p.header
    case .floor(let p): return p.header
    }
  }

  public var secure: Bool {
    switch self {
    case .voice(let p): return p.secure
    case .floor(let p): return p.secure
    }
  }

  public var seq: UInt32 {
    switch self {
    case .voice(let p): return p.seq
    case .floor(let p): return p.seq
    }
  }
}

public enum DecodeErrorReason: String, Error, Equatable, Sendable {
  case PACKET_TOO_LARGE
  case TRUNCATED_HEADER
  case INVALID_MAGIC
  case UNSUPPORTED_VERSION
  case INVALID_TYPE
  case INVALID_FLAGS
  case TRUNCATED_VOICE_HEADER
  case INVALID_CODEC
  case PAYLOAD_TOO_LARGE
  case TRUNCATED_VOICE_PAYLOAD
  case TRUNCATED_FLOOR_BODY
  case TRAILING_BYTES
  case INVALID_FLOOR_ACTION
  case INVALID_FLOOR_PRIORITY
}

/// Thrown by the encoders for invalid caller input (the Kotlin `require` failures).
public struct ProtocolEncodeError: Error, Equatable, CustomStringConvertible {
  public let description: String
  init(_ description: String) { self.description = description }
}
