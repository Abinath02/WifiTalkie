package com.abinath.wifitalkie.wtengine.engine.core.net

import com.abinath.wifitalkie.wtengine.engine.core.session.SessionConstants
import com.abinath.wifitalkie.wtengine.engine.core.session.SessionFrameErrorReason
import com.abinath.wifitalkie.wtengine.engine.core.session.SessionFrameType

enum class LinkPhase {
  HANDSHAKE,
  ESTABLISHED
}

sealed class FrameAssembleResult {
  data class Frames(val frames: List<ByteArray>) : FrameAssembleResult()
  data class Fatal(val reason: SessionFrameErrorReason) : FrameAssembleResult()
}

sealed class SingleFrameStepResult {
  data class Ok(val consumed: Int, val frame: ByteArray?) : SingleFrameStepResult()
  data class Fatal(val reason: SessionFrameErrorReason) : SingleFrameStepResult()
}

/**
 * Pure, phase-aware TCP frame assembler for WifiTalkie session wire frames:
 *   header = type u8 | version u8 (1) | length u32 BE (6 bytes)
 *   body   = bytes[length]
 *
 * Security invariants:
 * - Validates version, phase-allowed type (16..18 in HANDSHAKE, 19 in ESTABLISHED),
 *   and exact per-type body-length caps IMMEDIATELY when the 6-byte header completes,
 *   BEFORE allocating or buffering any body bytes.
 * - Fail-closed: on any error, releases all internal buffers immediately and ignores
 *   all subsequent `push(...)` input (returning the same Fatal reason).
 * - Never throws on arbitrary input.
 */
class FrameAssembler(initialPhase: LinkPhase = LinkPhase.HANDSHAKE) {
  companion object {
    const val MAX_TCP_LINKS: Int = 16
    const val MAX_HANDSHAKE_LINKS: Int = 4
    const val DEFAULT_HANDSHAKE_TIMEOUT_MS: Long = 10_000L

    private const val HS1_MIN_BODY = SessionConstants.HS1_BODY_SIZE
    private const val HS1_MAX_BODY = SessionConstants.HS1_BODY_SIZE
    private const val HS2_MIN_BODY = SessionConstants.HS2_FIXED_OVERHEAD + SessionConstants.CERT_MIN_WIRE_SIZE
    private const val HS2_MAX_BODY = SessionConstants.HS2_FIXED_OVERHEAD + SessionConstants.CERT_MAX_WIRE_SIZE
    private const val HS3_MIN_BODY = SessionConstants.HS3_FIXED_OVERHEAD + SessionConstants.CERT_MIN_WIRE_SIZE
    private const val HS3_MAX_BODY = SessionConstants.HS3_FIXED_OVERHEAD + SessionConstants.CERT_MAX_WIRE_SIZE
  }

  private var currentPhase: LinkPhase = initialPhase
  private var fatalReason: SessionFrameErrorReason? = null

  private val headerBuf = ByteArray(SessionConstants.SESSION_FRAME_HEADER_SIZE)
  private var headerPos: Int = 0

  private var frameBuf: ByteArray? = null
  private var framePos: Int = 0
  private var expectedFrameSize: Int = 0
  private var peakBodyAllocationBytes: Int = 0

  val phase: LinkPhase
    get() = currentPhase

  val isFatal: Boolean
    get() = fatalReason != null

  val bufferedBytes: Int
    get() = if (fatalReason != null) {
      0
    } else if (frameBuf != null) {
      framePos
    } else {
      headerPos
    }

  val peakAllocatedBodyBytes: Int
    get() = peakBodyAllocationBytes

  fun transitionToEstablished() {
    if (fatalReason != null) {
      return
    }
    currentPhase = LinkPhase.ESTABLISHED
  }

  fun push(bytes: ByteArray, offset: Int = 0, length: Int = bytes.size - offset): FrameAssembleResult {
    fatalReason?.let { return FrameAssembleResult.Fatal(it) }
    if (length <= 0 || offset < 0 || offset >= bytes.size) {
      return FrameAssembleResult.Frames(emptyList())
    }
    val end = minOf(bytes.size, offset + length)
    var cursor = offset
    val completed = mutableListOf<ByteArray>()

    while (cursor < end) {
      val activeFrame = frameBuf
      if (activeFrame == null) {
        val headerNeed = SessionConstants.SESSION_FRAME_HEADER_SIZE - headerPos
        val take = minOf(headerNeed, end - cursor)
        bytes.copyInto(headerBuf, destinationOffset = headerPos, startIndex = cursor, endIndex = cursor + take)
        headerPos += take
        cursor += take

        if (headerPos < SessionConstants.SESSION_FRAME_HEADER_SIZE) {
          break
        }

        val err = validateHeader(headerBuf, currentPhase)
        if (err != null) {
          return enterFatal(err)
        }

        val bodyLen = readU32Be(headerBuf, 2).toInt()
        val totalLen = SessionConstants.SESSION_FRAME_HEADER_SIZE + bodyLen
        val buf = ByteArray(totalLen)
        headerBuf.copyInto(buf, destinationOffset = 0)
        if (bodyLen > peakBodyAllocationBytes) {
          peakBodyAllocationBytes = bodyLen
        }
        frameBuf = buf
        framePos = SessionConstants.SESSION_FRAME_HEADER_SIZE
        expectedFrameSize = totalLen
        headerPos = 0
      } else {
        val remaining = expectedFrameSize - framePos
        val take = minOf(remaining, end - cursor)
        bytes.copyInto(activeFrame, destinationOffset = framePos, startIndex = cursor, endIndex = cursor + take)
        framePos += take
        cursor += take

        if (framePos == expectedFrameSize) {
          completed.add(activeFrame)
          frameBuf = null
          framePos = 0
          expectedFrameSize = 0
        }
      }
    }

    return FrameAssembleResult.Frames(completed)
  }

  /**
   * Consumes bytes from [offset, offset + length) stopping immediately once a single complete
   * frame is assembled. Allows a caller (e.g., TCP responder after HS3) to transition phases
   * before parsing trailing bytes that arrived in the same read() segment.
   */
  fun pushSingleFrame(
    bytes: ByteArray,
    offset: Int = 0,
    length: Int = bytes.size - offset
  ): SingleFrameStepResult {
    fatalReason?.let { return SingleFrameStepResult.Fatal(it) }
    if (length <= 0 || offset < 0 || offset >= bytes.size) {
      return SingleFrameStepResult.Ok(consumed = 0, frame = null)
    }
    val end = minOf(bytes.size, offset + length)
    var cursor = offset

    while (cursor < end) {
      val activeFrame = frameBuf
      if (activeFrame == null) {
        val headerNeed = SessionConstants.SESSION_FRAME_HEADER_SIZE - headerPos
        val take = minOf(headerNeed, end - cursor)
        bytes.copyInto(headerBuf, destinationOffset = headerPos, startIndex = cursor, endIndex = cursor + take)
        headerPos += take
        cursor += take

        if (headerPos < SessionConstants.SESSION_FRAME_HEADER_SIZE) {
          break
        }

        val err = validateHeader(headerBuf, currentPhase)
        if (err != null) {
          enterFatal(err)
          return SingleFrameStepResult.Fatal(err)
        }

        val bodyLen = readU32Be(headerBuf, 2).toInt()
        val totalLen = SessionConstants.SESSION_FRAME_HEADER_SIZE + bodyLen
        val buf = ByteArray(totalLen)
        headerBuf.copyInto(buf, destinationOffset = 0)
        if (bodyLen > peakBodyAllocationBytes) {
          peakBodyAllocationBytes = bodyLen
        }
        frameBuf = buf
        framePos = SessionConstants.SESSION_FRAME_HEADER_SIZE
        expectedFrameSize = totalLen
        headerPos = 0
      } else {
        val remaining = expectedFrameSize - framePos
        val take = minOf(remaining, end - cursor)
        bytes.copyInto(activeFrame, destinationOffset = framePos, startIndex = cursor, endIndex = cursor + take)
        framePos += take
        cursor += take

        if (framePos == expectedFrameSize) {
          frameBuf = null
          framePos = 0
          expectedFrameSize = 0
          return SingleFrameStepResult.Ok(consumed = cursor - offset, frame = activeFrame)
        }
      }
    }

    return SingleFrameStepResult.Ok(consumed = cursor - offset, frame = null)
  }

  private fun enterFatal(reason: SessionFrameErrorReason): FrameAssembleResult.Fatal {
    fatalReason = reason
    headerBuf.fill(0)
    headerPos = 0
    frameBuf?.fill(0)
    frameBuf = null
    framePos = 0
    expectedFrameSize = 0
    return FrameAssembleResult.Fatal(reason)
  }

  private fun validateHeader(header: ByteArray, phase: LinkPhase): SessionFrameErrorReason? {
    val type = header[0].toInt() and 0xFF
    val version = header[1].toInt() and 0xFF
    val bodyLen = readU32Be(header, 2)

    if (version != SessionConstants.SESSION_FRAME_VERSION) {
      return SessionFrameErrorReason.BAD_VERSION
    }

    val allowed = when (phase) {
      LinkPhase.HANDSHAKE ->
        type == SessionFrameType.HS1 ||
          type == SessionFrameType.HS2 ||
          type == SessionFrameType.HS3
      LinkPhase.ESTABLISHED ->
        type == SessionFrameType.RECORD
    }
    if (!allowed) {
      return SessionFrameErrorReason.BAD_TYPE
    }

    val (minBody, maxBody) = when (type) {
      SessionFrameType.HS1 -> HS1_MIN_BODY.toLong() to HS1_MAX_BODY.toLong()
      SessionFrameType.HS2 -> HS2_MIN_BODY.toLong() to HS2_MAX_BODY.toLong()
      SessionFrameType.HS3 -> HS3_MIN_BODY.toLong() to HS3_MAX_BODY.toLong()
      SessionFrameType.RECORD -> SessionConstants.RECORD_BODY_MIN.toLong() to SessionConstants.RECORD_BODY_MAX.toLong()
      else -> return SessionFrameErrorReason.BAD_TYPE
    }

    if (bodyLen > maxBody) {
      return SessionFrameErrorReason.FRAME_TOO_LARGE
    }
    if (bodyLen < minBody) {
      return SessionFrameErrorReason.BAD_LENGTH
    }
    return null
  }

  private fun readU32Be(bytes: ByteArray, offset: Int): Long {
    val b0 = (bytes[offset].toInt() and 0xFF).toLong()
    val b1 = (bytes[offset + 1].toInt() and 0xFF).toLong()
    val b2 = (bytes[offset + 2].toInt() and 0xFF).toLong()
    val b3 = (bytes[offset + 3].toInt() and 0xFF).toLong()
    return (b0 shl 24) or (b1 shl 16) or (b2 shl 8) or b3
  }
}
