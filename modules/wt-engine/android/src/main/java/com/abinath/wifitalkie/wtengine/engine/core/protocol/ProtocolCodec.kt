package com.abinath.wifitalkie.wtengine.engine.core.protocol

object ProtocolCodec {
  private fun requireUintRange(value: Long, max: Long, name: String) {
    require(value in 0L..max) {
      "$name must be in [0, $max], got $value"
    }
  }

  private fun requireUintRange(value: Int, max: Int, name: String) {
    require(value in 0..max) {
      "$name must be in [0, $max], got $value"
    }
  }

  private fun writeU16Be(out: ByteArray, offset: Int, value: Int) {
    out[offset] = ((value ushr 8) and 0xFF).toByte()
    out[offset + 1] = (value and 0xFF).toByte()
  }

  private fun writeU32Be(out: ByteArray, offset: Int, value: Long) {
    out[offset] = ((value ushr 24) and 0xFFL).toByte()
    out[offset + 1] = ((value ushr 16) and 0xFFL).toByte()
    out[offset + 2] = ((value ushr 8) and 0xFFL).toByte()
    out[offset + 3] = (value and 0xFFL).toByte()
  }

  private fun readU8(bytes: ByteArray, offset: Int): Int = bytes[offset].toInt() and 0xFF

  private fun readU16Be(bytes: ByteArray, offset: Int): Int {
    val b0 = bytes[offset].toInt() and 0xFF
    val b1 = bytes[offset + 1].toInt() and 0xFF
    return (b0 shl 8) or b1
  }

  private fun readU32Be(bytes: ByteArray, offset: Int): Long {
    val b0 = (bytes[offset].toInt() and 0xFF).toLong()
    val b1 = (bytes[offset + 1].toInt() and 0xFF).toLong()
    val b2 = (bytes[offset + 2].toInt() and 0xFF).toLong()
    val b3 = (bytes[offset + 3].toInt() and 0xFF).toLong()
    return (b0 shl 24) or (b1 shl 16) or (b2 shl 8) or b3
  }

  private fun writeCommonHeader(
    out: ByteArray,
    type: Int,
    header: CommonHeader,
    flags: Int
  ) {
    requireUintRange(flags, 0xFF, "header.flags")
    require((flags and PacketFlags.RESERVED_MASK) == 0) {
      "header.flags bits 1-7 are reserved and must be 0, got 0x${flags.toString(16)}"
    }
    require(header.senderShortId.size == ProtocolConstants.SENDER_SHORT_ID_BYTES) {
      "header.senderShortId must be ${ProtocolConstants.SENDER_SHORT_ID_BYTES} bytes, got ${header.senderShortId.size}"
    }
    requireUintRange(header.roomId, 0xFFFFFFFFL, "header.roomId")
    requireUintRange(header.keyEpoch, 0xFF, "header.keyEpoch")
    requireUintRange(header.sessionId, 0xFFFFFFFFL, "header.sessionId")

    out[0] = ProtocolConstants.PROTOCOL_MAGIC.toByte()
    out[1] = ProtocolConstants.PROTOCOL_VERSION.toByte()
    out[2] = type.toByte()
    out[3] = flags.toByte()
    header.senderShortId.copyInto(out, destinationOffset = 4)
    writeU32Be(out, 12, header.roomId)
    out[16] = header.keyEpoch.toByte()
    writeU32Be(out, 17, header.sessionId)
  }

  fun encodeVoice(packet: VoicePacket): ByteArray {
    requireUintRange(packet.seq, 0xFFFFFFFFL, "voice.seq")
    requireUintRange(packet.timestamp, 0xFFFFFFFFL, "voice.timestamp")
    require(packet.codec == AudioCodec.OPUS_16KHZ_MONO_20MS) {
      "Unsupported voice.codec: ${packet.codec}"
    }

    val isSecure = packet.secure || (packet.header.flags and PacketFlags.SECURE) != 0
    val flags = if (isSecure) packet.header.flags or PacketFlags.SECURE else packet.header.flags
    val maxPayload = if (isSecure) {
      ProtocolConstants.MAX_SECURE_VOICE_PAYLOAD_BYTES
    } else {
      ProtocolConstants.MAX_VOICE_PAYLOAD_BYTES
    }

    require(packet.payload.size <= maxPayload) {
      "voice.payload length ${packet.payload.size} exceeds max $maxPayload"
    }
    if (isSecure) {
      val tag = packet.tag
      require(tag != null && tag.size == ProtocolConstants.AEAD_TAG_SIZE) {
        "Secure VOICE packet requires a ${ProtocolConstants.AEAD_TAG_SIZE}-byte tag"
      }
    } else {
      require(packet.tag == null) {
        "Plaintext VOICE packet must not carry an AEAD tag"
      }
    }

    val totalLength =
      ProtocolConstants.VOICE_HEADER_SIZE +
        packet.payload.size +
        if (isSecure) ProtocolConstants.AEAD_TAG_SIZE else 0
    val out = ByteArray(totalLength)

    writeCommonHeader(out, PacketType.VOICE, packet.header, flags)
    writeU32Be(out, 21, packet.seq)
    writeU32Be(out, 25, packet.timestamp)
    out[29] = packet.codec.toByte()
    writeU16Be(out, 30, packet.payload.size)
    packet.payload.copyInto(out, destinationOffset = ProtocolConstants.VOICE_HEADER_SIZE)
    if (isSecure) {
      packet.tag!!.copyInto(
        out,
        destinationOffset = ProtocolConstants.VOICE_HEADER_SIZE + packet.payload.size
      )
    }

    return out
  }

  fun encodeFloor(packet: FloorPacket): ByteArray {
    require(
      packet.action == FloorAction.START ||
        packet.action == FloorAction.HEARTBEAT ||
        packet.action == FloorAction.STOP
    ) {
      "Unsupported floor.action: ${packet.action}"
    }
    require(
      packet.priority == FloorPriority.NORMAL ||
        packet.priority == FloorPriority.SUPERVISOR ||
        packet.priority == FloorPriority.ADMIN ||
        packet.priority == FloorPriority.EMERGENCY
    ) {
      "Unsupported floor.priority: ${packet.priority}"
    }
    requireUintRange(packet.floorSeq, 0xFFFF, "floor.floorSeq")
    requireUintRange(packet.seq, 0xFFFFFFFFL, "floor.seq")

    val isSecure = packet.secure || (packet.header.flags and PacketFlags.SECURE) != 0
    val flags = if (isSecure) packet.header.flags or PacketFlags.SECURE else packet.header.flags

    if (isSecure) {
      val tag = packet.tag
      require(tag != null && tag.size == ProtocolConstants.AEAD_TAG_SIZE) {
        "Secure FLOOR packet requires a ${ProtocolConstants.AEAD_TAG_SIZE}-byte tag"
      }
    } else {
      require(packet.tag == null) {
        "Plaintext FLOOR packet must not carry an AEAD tag"
      }
    }

    val out = ByteArray(
      if (isSecure) ProtocolConstants.SECURE_FLOOR_PACKET_SIZE else ProtocolConstants.FLOOR_PACKET_SIZE
    )
    writeCommonHeader(out, PacketType.FLOOR, packet.header, flags)
    out[21] = packet.action.toByte()
    out[22] = packet.priority.toByte()
    writeU16Be(out, 23, packet.floorSeq)
    writeU32Be(out, 25, packet.seq)
    if (isSecure) {
      packet.tag!!.copyInto(out, destinationOffset = ProtocolConstants.FLOOR_PACKET_SIZE)
    }

    return out
  }

  fun encode(packet: ProtocolPacket): ByteArray = when (packet) {
    is VoicePacket -> encodeVoice(packet)
    is FloorPacket -> encodeFloor(packet)
  }

  /**
   * Decodes a wire-format v1 VOICE or FLOOR datagram (plaintext or SECURE envelope).
   * Never throws on untrusted/malformed input.
   */
  fun decode(bytes: ByteArray): DecodeResult {
    if (bytes.size > ProtocolConstants.MAX_UDP_PAYLOAD_BYTES) {
      return DecodeResult.Err(DecodeErrorReason.PACKET_TOO_LARGE)
    }
    if (bytes.size < ProtocolConstants.COMMON_HEADER_SIZE) {
      return DecodeResult.Err(DecodeErrorReason.TRUNCATED_HEADER)
    }

    val magic = readU8(bytes, 0)
    if (magic != ProtocolConstants.PROTOCOL_MAGIC) {
      return DecodeResult.Err(DecodeErrorReason.INVALID_MAGIC)
    }

    val version = readU8(bytes, 1)
    if (version != ProtocolConstants.PROTOCOL_VERSION) {
      return DecodeResult.Err(DecodeErrorReason.UNSUPPORTED_VERSION)
    }

    val type = readU8(bytes, 2)
    if (type != PacketType.VOICE && type != PacketType.FLOOR) {
      return DecodeResult.Err(DecodeErrorReason.INVALID_TYPE)
    }

    val flags = readU8(bytes, 3)
    if ((flags and PacketFlags.RESERVED_MASK) != 0) {
      return DecodeResult.Err(DecodeErrorReason.INVALID_FLAGS)
    }
    val secure = (flags and PacketFlags.SECURE) != 0

    val header = CommonHeader(
      flags = flags,
      senderShortId = bytes.copyOfRange(4, 4 + ProtocolConstants.SENDER_SHORT_ID_BYTES),
      roomId = readU32Be(bytes, 12),
      keyEpoch = readU8(bytes, 16),
      sessionId = readU32Be(bytes, 17)
    )

    if (type == PacketType.VOICE) {
      if (bytes.size < ProtocolConstants.VOICE_HEADER_SIZE) {
        return DecodeResult.Err(DecodeErrorReason.TRUNCATED_VOICE_HEADER)
      }

      val seq = readU32Be(bytes, 21)
      val timestamp = readU32Be(bytes, 25)
      val codec = readU8(bytes, 29)
      if (codec != AudioCodec.OPUS_16KHZ_MONO_20MS) {
        return DecodeResult.Err(DecodeErrorReason.INVALID_CODEC)
      }

      val payloadLen = readU16Be(bytes, 30)
      val maxPayload = if (secure) {
        ProtocolConstants.MAX_SECURE_VOICE_PAYLOAD_BYTES
      } else {
        ProtocolConstants.MAX_VOICE_PAYLOAD_BYTES
      }
      if (payloadLen > maxPayload) {
        return DecodeResult.Err(DecodeErrorReason.PAYLOAD_TOO_LARGE)
      }

      val payloadEnd = ProtocolConstants.VOICE_HEADER_SIZE + payloadLen
      val expectedLength = payloadEnd + if (secure) ProtocolConstants.AEAD_TAG_SIZE else 0
      if (bytes.size < expectedLength) {
        return DecodeResult.Err(DecodeErrorReason.TRUNCATED_VOICE_PAYLOAD)
      }
      if (bytes.size > expectedLength) {
        return DecodeResult.Err(DecodeErrorReason.TRAILING_BYTES)
      }

      val payload = bytes.copyOfRange(ProtocolConstants.VOICE_HEADER_SIZE, payloadEnd)
      val tag = if (secure) bytes.copyOfRange(payloadEnd, expectedLength) else null

      return DecodeResult.Ok(
        VoicePacket(
          header = header,
          seq = seq,
          timestamp = timestamp,
          codec = codec,
          payload = payload,
          secure = secure,
          tag = tag
        )
      )
    }

    // PacketType.FLOOR
    val expectedFloorLength = if (secure) {
      ProtocolConstants.SECURE_FLOOR_PACKET_SIZE
    } else {
      ProtocolConstants.FLOOR_PACKET_SIZE
    }
    if (bytes.size < expectedFloorLength) {
      return DecodeResult.Err(DecodeErrorReason.TRUNCATED_FLOOR_BODY)
    }
    if (bytes.size > expectedFloorLength) {
      return DecodeResult.Err(DecodeErrorReason.TRAILING_BYTES)
    }

    val action = readU8(bytes, 21)
    if (
      action != FloorAction.START &&
      action != FloorAction.HEARTBEAT &&
      action != FloorAction.STOP
    ) {
      return DecodeResult.Err(DecodeErrorReason.INVALID_FLOOR_ACTION)
    }

    val priority = readU8(bytes, 22)
    if (
      priority != FloorPriority.NORMAL &&
      priority != FloorPriority.SUPERVISOR &&
      priority != FloorPriority.ADMIN &&
      priority != FloorPriority.EMERGENCY
    ) {
      return DecodeResult.Err(DecodeErrorReason.INVALID_FLOOR_PRIORITY)
    }

    val floorSeq = readU16Be(bytes, 23)
    val seq = readU32Be(bytes, 25)
    val tag = if (secure) {
      bytes.copyOfRange(ProtocolConstants.FLOOR_PACKET_SIZE, ProtocolConstants.SECURE_FLOOR_PACKET_SIZE)
    } else {
      null
    }

    return DecodeResult.Ok(
      FloorPacket(
        header = header,
        action = action,
        priority = priority,
        floorSeq = floorSeq,
        seq = seq,
        secure = secure,
        tag = tag
      )
    )
  }
}
