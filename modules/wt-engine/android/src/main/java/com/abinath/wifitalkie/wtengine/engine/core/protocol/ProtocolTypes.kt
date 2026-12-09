package com.abinath.wifitalkie.wtengine.engine.core.protocol

data class CommonHeader(
  val flags: Int,
  val senderShortId: ByteArray,
  val roomId: Long,
  val keyEpoch: Int,
  val sessionId: Long
) {
  override fun equals(other: Any?): Boolean {
    if (this === other) return true
    if (other !is CommonHeader) return false
    return flags == other.flags &&
      senderShortId.contentEquals(other.senderShortId) &&
      roomId == other.roomId &&
      keyEpoch == other.keyEpoch &&
      sessionId == other.sessionId
  }

  override fun hashCode(): Int {
    var result = flags
    result = 31 * result + senderShortId.contentHashCode()
    result = 31 * result + roomId.hashCode()
    result = 31 * result + keyEpoch
    result = 31 * result + sessionId.hashCode()
    return result
  }
}

sealed class ProtocolPacket {
  abstract val type: Int
  abstract val header: CommonHeader
  abstract val secure: Boolean
  abstract val tag: ByteArray?
}

data class VoicePacket(
  override val header: CommonHeader,
  val seq: Long,
  val timestamp: Long,
  val codec: Int,
  val payload: ByteArray,
  override val secure: Boolean = false,
  override val tag: ByteArray? = null
) : ProtocolPacket() {
  override val type: Int = PacketType.VOICE

  override fun equals(other: Any?): Boolean {
    if (this === other) return true
    if (other !is VoicePacket) return false
    return header == other.header &&
      seq == other.seq &&
      timestamp == other.timestamp &&
      codec == other.codec &&
      payload.contentEquals(other.payload) &&
      secure == other.secure &&
      ((tag == null && other.tag == null) || (tag != null && other.tag != null && tag.contentEquals(other.tag)))
  }

  override fun hashCode(): Int {
    var result = header.hashCode()
    result = 31 * result + seq.hashCode()
    result = 31 * result + timestamp.hashCode()
    result = 31 * result + codec
    result = 31 * result + payload.contentHashCode()
    result = 31 * result + secure.hashCode()
    result = 31 * result + (tag?.contentHashCode() ?: 0)
    return result
  }
}

data class FloorPacket(
  override val header: CommonHeader,
  val action: Int,
  val priority: Int,
  val floorSeq: Int,
  val seq: Long,
  override val secure: Boolean = false,
  override val tag: ByteArray? = null
) : ProtocolPacket() {
  override val type: Int = PacketType.FLOOR

  override fun equals(other: Any?): Boolean {
    if (this === other) return true
    if (other !is FloorPacket) return false
    return header == other.header &&
      action == other.action &&
      priority == other.priority &&
      floorSeq == other.floorSeq &&
      seq == other.seq &&
      secure == other.secure &&
      ((tag == null && other.tag == null) || (tag != null && other.tag != null && tag.contentEquals(other.tag)))
  }

  override fun hashCode(): Int {
    var result = header.hashCode()
    result = 31 * result + action
    result = 31 * result + priority
    result = 31 * result + floorSeq
    result = 31 * result + seq.hashCode()
    result = 31 * result + secure.hashCode()
    result = 31 * result + (tag?.contentHashCode() ?: 0)
    return result
  }
}

enum class DecodeErrorReason {
  PACKET_TOO_LARGE,
  TRUNCATED_HEADER,
  INVALID_MAGIC,
  UNSUPPORTED_VERSION,
  INVALID_TYPE,
  INVALID_FLAGS,
  TRUNCATED_VOICE_HEADER,
  INVALID_CODEC,
  PAYLOAD_TOO_LARGE,
  TRUNCATED_VOICE_PAYLOAD,
  TRUNCATED_FLOOR_BODY,
  TRAILING_BYTES,
  INVALID_FLOOR_ACTION,
  INVALID_FLOOR_PRIORITY
}

sealed class DecodeResult {
  data class Ok(val packet: ProtocolPacket) : DecodeResult()
  data class Err(val reason: DecodeErrorReason) : DecodeResult()
}
