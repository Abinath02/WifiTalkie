package com.abinath.wifitalkie.wtengine.engine.core.session

object SessionConstants {
  const val SESSION_FRAME_VERSION: Int = 1
  const val SESSION_FRAME_HEADER_SIZE: Int = 6 // type u8 + version u8 + length u32 BE

  const val HANDSHAKE_PROTOCOL_VERSION: Int = 1

  const val HS1_BODY_SIZE: Int = 97
  const val HS2_FIXED_PREFIX_SIZE: Int = 66
  const val HS2_FIXED_OVERHEAD: Int = 130
  const val HS3_FIXED_PREFIX_SIZE: Int = 2
  const val HS3_FIXED_OVERHEAD: Int = 66
  const val CERT_MIN_WIRE_SIZE: Int = 172
  const val CERT_MAX_WIRE_SIZE: Int = 203

  const val RECORD_FLAG_FINAL: Int = 0
  const val RECORD_FLAG_MORE: Int = 1
  const val RECORD_FLAG_SIZE: Int = 1
  const val MAX_RECORD_CHUNK: Int = 16_384
  const val RECORD_TAG_SIZE: Int = 16
  const val RECORD_BODY_MIN: Int = RECORD_FLAG_SIZE + RECORD_TAG_SIZE // 17
  const val RECORD_BODY_MAX: Int = RECORD_FLAG_SIZE + MAX_RECORD_CHUNK + RECORD_TAG_SIZE // 16,401
  const val RECORD_FRAME_MIN: Int = SESSION_FRAME_HEADER_SIZE + RECORD_BODY_MIN // 23
  const val RECORD_FRAME_MAX: Int = SESSION_FRAME_HEADER_SIZE + RECORD_BODY_MAX // 16,407

  const val MAX_SESSION_MESSAGE_SIZE: Int = 65_536 // 4 * 16,384
  const val RECORD_COUNTER_LIMIT: Long = 0xFFFFFFF0L
}

object SessionFrameType {
  const val HS1: Int = 16
  const val HS2: Int = 17
  const val HS3: Int = 18
  const val RECORD: Int = 19
}

enum class SessionFrameErrorReason {
  BAD_LENGTH,
  FRAME_TOO_LARGE,
  BAD_VERSION,
  BAD_TYPE,
  TRAILING_BYTES,
  BAD_CERT_LEN
}

data class RecordFrameBody(
  val header: ByteArray,
  val ciphertextWithTag: ByteArray
) {
  override fun equals(other: Any?): Boolean {
    if (this === other) return true
    if (other !is RecordFrameBody) return false
    return header.contentEquals(other.header) && ciphertextWithTag.contentEquals(other.ciphertextWithTag)
  }

  override fun hashCode(): Int {
    var result = header.contentHashCode()
    result = 31 * result + ciphertextWithTag.contentHashCode()
    return result
  }
}

sealed class DecodedSessionFrame {
  data class Hs1(val rawBody: ByteArray) : DecodedSessionFrame()
  data class Hs2(val rawBody: ByteArray) : DecodedSessionFrame()
  data class Hs3(val rawBody: ByteArray) : DecodedSessionFrame()
  data class Record(val body: RecordFrameBody) : DecodedSessionFrame()
}

sealed class DecodeSessionFrameResult {
  data class Ok(val frame: DecodedSessionFrame) : DecodeSessionFrameResult()
  data class Err(val reason: SessionFrameErrorReason) : DecodeSessionFrameResult()
}

enum class ChannelErrorReason {
  CHANNEL_CLOSED,
  MESSAGE_TOO_LARGE,
  COUNTER_LIMIT,
  BAD_FRAME,
  DECRYPT_FAILED,
  BAD_FLAG,
  REASSEMBLY_OVERFLOW
}

sealed class SealResult {
  data class Ok(val frames: List<ByteArray>) : SealResult()
  data class Err(val reason: ChannelErrorReason) : SealResult()
}

sealed class OpenResult {
  data class Opened(val message: ByteArray) : OpenResult() {
    override fun equals(other: Any?): Boolean {
      if (this === other) return true
      if (other !is Opened) return false
      return message.contentEquals(other.message)
    }

    override fun hashCode(): Int = message.contentHashCode()
  }

  data object Pending : OpenResult()
  data class Fatal(val reason: ChannelErrorReason) : OpenResult()
}
