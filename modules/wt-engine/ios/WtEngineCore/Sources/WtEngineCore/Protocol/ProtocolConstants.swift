// Swift twin of engine/core/protocol/ProtocolConstants.kt (wire format v1, docs/PROTOCOL.md).

public enum ProtocolConstants {
  public static let protocolMagic: UInt8 = 0x57 // 'W'
  public static let protocolVersion: UInt8 = 1

  public static let udpVoiceFloorPort: UInt16 = 50005
  public static let tcpControlPort: UInt16 = 50015

  public static let maxUdpPayloadBytes = 1200
  public static let senderShortIdBytes = 8

  public static let commonHeaderSize = 21
  public static let voiceHeaderSize = 32
  public static let aeadTagSize = 16
  public static let maxVoicePayloadBytes = maxUdpPayloadBytes - voiceHeaderSize // 1168
  public static let maxSecureVoicePayloadBytes = maxUdpPayloadBytes - voiceHeaderSize - aeadTagSize // 1152
  public static let floorPacketSize = 29
  public static let secureFloorPacketSize = floorPacketSize + aeadTagSize // 45

  public static let voiceSampleRateHz = 16000
  public static let voiceFrameDurationMs = 20
  public static let voiceSamplesPerFrame = 320
}

public enum PacketFlags {
  public static let none: UInt8 = 0x00
  public static let secure: UInt8 = 0x01
  public static let reservedMask: UInt8 = 0xFE
}

public enum PacketType {
  public static let voice: UInt8 = 1
  public static let floor: UInt8 = 2
  public static let reserved: UInt8 = 3
}

public enum AudioCodec {
  public static let opus16kMono20ms: UInt8 = 1
}

public enum FloorAction {
  public static let start: UInt8 = 1
  public static let heartbeat: UInt8 = 2
  public static let stop: UInt8 = 3

  static func isValid(_ v: UInt8) -> Bool { v == start || v == heartbeat || v == stop }
}

public enum FloorPriority {
  public static let normal: UInt8 = 0
  public static let supervisor: UInt8 = 1
  public static let admin: UInt8 = 2
  public static let emergency: UInt8 = 3

  static func isValid(_ v: UInt8) -> Bool { v <= emergency }
}
