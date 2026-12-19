// Swift twin of engine/core/protocol/ProtocolCodec.kt. Field widths are enforced by the
// Swift types (UInt32 roomId etc.), so only the remaining Kotlin `require` checks throw here.

public enum ProtocolCodec {
  private static func writeCommonHeader(
    _ out: inout [UInt8], type: UInt8, header: CommonHeader, flags: UInt8
  ) throws {
    if flags & PacketFlags.reservedMask != 0 {
      throw ProtocolEncodeError("header.flags bits 1-7 are reserved and must be 0")
    }
    if header.senderShortId.count != ProtocolConstants.senderShortIdBytes {
      throw ProtocolEncodeError(
        "header.senderShortId must be \(ProtocolConstants.senderShortIdBytes) bytes, got \(header.senderShortId.count)")
    }
    out[0] = ProtocolConstants.protocolMagic
    out[1] = ProtocolConstants.protocolVersion
    out[2] = type
    out[3] = flags
    out.replaceSubrange(4..<12, with: header.senderShortId)
    writeU32BE(&out, 12, header.roomId)
    out[16] = header.keyEpoch
    writeU32BE(&out, 17, header.sessionId)
  }

  public static func encodeVoice(_ packet: VoicePacket) throws -> [UInt8] {
    if packet.codec != AudioCodec.opus16kMono20ms {
      throw ProtocolEncodeError("Unsupported voice.codec: \(packet.codec)")
    }
    let isSecure = packet.secure || (packet.header.flags & PacketFlags.secure) != 0
    let flags = isSecure ? packet.header.flags | PacketFlags.secure : packet.header.flags
    let maxPayload =
      isSecure ? ProtocolConstants.maxSecureVoicePayloadBytes : ProtocolConstants.maxVoicePayloadBytes
    if packet.payload.count > maxPayload {
      throw ProtocolEncodeError("voice.payload length \(packet.payload.count) exceeds max \(maxPayload)")
    }
    if isSecure {
      guard let tag = packet.tag, tag.count == ProtocolConstants.aeadTagSize else {
        throw ProtocolEncodeError("Secure VOICE packet requires a 16-byte tag")
      }
      _ = tag
    } else if packet.tag != nil {
      throw ProtocolEncodeError("Plaintext VOICE packet must not carry an AEAD tag")
    }

    let total =
      ProtocolConstants.voiceHeaderSize + packet.payload.count
      + (isSecure ? ProtocolConstants.aeadTagSize : 0)
    var out = [UInt8](repeating: 0, count: total)
    try writeCommonHeader(&out, type: PacketType.voice, header: packet.header, flags: flags)
    writeU32BE(&out, 21, packet.seq)
    writeU32BE(&out, 25, packet.timestamp)
    out[29] = packet.codec
    writeU16BE(&out, 30, UInt16(packet.payload.count))
    let payloadEnd = ProtocolConstants.voiceHeaderSize + packet.payload.count
    out.replaceSubrange(ProtocolConstants.voiceHeaderSize..<payloadEnd, with: packet.payload)
    if isSecure, let tag = packet.tag {
      out.replaceSubrange(payloadEnd..<total, with: tag)
    }
    return out
  }

  public static func encodeFloor(_ packet: FloorPacket) throws -> [UInt8] {
    if !FloorAction.isValid(packet.action) {
      throw ProtocolEncodeError("Unsupported floor.action: \(packet.action)")
    }
    if !FloorPriority.isValid(packet.priority) {
      throw ProtocolEncodeError("Unsupported floor.priority: \(packet.priority)")
    }
    let isSecure = packet.secure || (packet.header.flags & PacketFlags.secure) != 0
    let flags = isSecure ? packet.header.flags | PacketFlags.secure : packet.header.flags
    if isSecure {
      guard let tag = packet.tag, tag.count == ProtocolConstants.aeadTagSize else {
        throw ProtocolEncodeError("Secure FLOOR packet requires a 16-byte tag")
      }
      _ = tag
    } else if packet.tag != nil {
      throw ProtocolEncodeError("Plaintext FLOOR packet must not carry an AEAD tag")
    }

    var out = [UInt8](
      repeating: 0,
      count: isSecure ? ProtocolConstants.secureFloorPacketSize : ProtocolConstants.floorPacketSize)
    try writeCommonHeader(&out, type: PacketType.floor, header: packet.header, flags: flags)
    out[21] = packet.action
    out[22] = packet.priority
    writeU16BE(&out, 23, packet.floorSeq)
    writeU32BE(&out, 25, packet.seq)
    if isSecure, let tag = packet.tag {
      out.replaceSubrange(ProtocolConstants.floorPacketSize..<ProtocolConstants.secureFloorPacketSize, with: tag)
    }
    return out
  }

  public static func encode(_ packet: ProtocolPacket) throws -> [UInt8] {
    switch packet {
    case .voice(let p): return try encodeVoice(p)
    case .floor(let p): return try encodeFloor(p)
    }
  }

  /// Decodes a v1 VOICE or FLOOR datagram (plaintext or SECURE envelope).
  /// Never traps on untrusted input.
  public static func decode(_ bytes: [UInt8]) -> Result<ProtocolPacket, DecodeErrorReason> {
    if bytes.count > ProtocolConstants.maxUdpPayloadBytes { return .failure(.PACKET_TOO_LARGE) }
    if bytes.count < ProtocolConstants.commonHeaderSize { return .failure(.TRUNCATED_HEADER) }
    if bytes[0] != ProtocolConstants.protocolMagic { return .failure(.INVALID_MAGIC) }
    if bytes[1] != ProtocolConstants.protocolVersion { return .failure(.UNSUPPORTED_VERSION) }
    let type = bytes[2]
    if type != PacketType.voice && type != PacketType.floor { return .failure(.INVALID_TYPE) }
    let flags = bytes[3]
    if flags & PacketFlags.reservedMask != 0 { return .failure(.INVALID_FLAGS) }
    let secure = (flags & PacketFlags.secure) != 0

    let header = CommonHeader(
      flags: flags,
      senderShortId: Array(bytes[4..<(4 + ProtocolConstants.senderShortIdBytes)]),
      roomId: readU32BE(bytes, 12),
      keyEpoch: bytes[16],
      sessionId: readU32BE(bytes, 17))

    if type == PacketType.voice {
      if bytes.count < ProtocolConstants.voiceHeaderSize { return .failure(.TRUNCATED_VOICE_HEADER) }
      let seq = readU32BE(bytes, 21)
      let timestamp = readU32BE(bytes, 25)
      let codec = bytes[29]
      if codec != AudioCodec.opus16kMono20ms { return .failure(.INVALID_CODEC) }
      let payloadLen = Int(readU16BE(bytes, 30))
      let maxPayload =
        secure ? ProtocolConstants.maxSecureVoicePayloadBytes : ProtocolConstants.maxVoicePayloadBytes
      if payloadLen > maxPayload { return .failure(.PAYLOAD_TOO_LARGE) }
      let payloadEnd = ProtocolConstants.voiceHeaderSize + payloadLen
      let expected = payloadEnd + (secure ? ProtocolConstants.aeadTagSize : 0)
      if bytes.count < expected { return .failure(.TRUNCATED_VOICE_PAYLOAD) }
      if bytes.count > expected { return .failure(.TRAILING_BYTES) }
      return .success(
        .voice(
          VoicePacket(
            header: header, seq: seq, timestamp: timestamp, codec: codec,
            payload: Array(bytes[ProtocolConstants.voiceHeaderSize..<payloadEnd]),
            secure: secure,
            tag: secure ? Array(bytes[payloadEnd..<expected]) : nil)))
    }

    let expectedFloor =
      secure ? ProtocolConstants.secureFloorPacketSize : ProtocolConstants.floorPacketSize
    if bytes.count < expectedFloor { return .failure(.TRUNCATED_FLOOR_BODY) }
    if bytes.count > expectedFloor { return .failure(.TRAILING_BYTES) }
    let action = bytes[21]
    if !FloorAction.isValid(action) { return .failure(.INVALID_FLOOR_ACTION) }
    let priority = bytes[22]
    if !FloorPriority.isValid(priority) { return .failure(.INVALID_FLOOR_PRIORITY) }
    return .success(
      .floor(
        FloorPacket(
          header: header, action: action, priority: priority,
          floorSeq: readU16BE(bytes, 23), seq: readU32BE(bytes, 25),
          secure: secure,
          tag: secure
            ? Array(bytes[ProtocolConstants.floorPacketSize..<ProtocolConstants.secureFloorPacketSize])
            : nil)))
  }
}
