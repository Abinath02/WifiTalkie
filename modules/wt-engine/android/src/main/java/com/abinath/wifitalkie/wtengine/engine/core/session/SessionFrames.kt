package com.abinath.wifitalkie.wtengine.engine.core.session

object SessionFrames {
  private fun writeU32Be(out: ByteArray, offset: Int, value: Long) {
    out[offset] = ((value ushr 24) and 0xFFL).toByte()
    out[offset + 1] = ((value ushr 16) and 0xFFL).toByte()
    out[offset + 2] = ((value ushr 8) and 0xFFL).toByte()
    out[offset + 3] = (value and 0xFFL).toByte()
  }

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

  fun buildSessionHeader(type: Int, bodyLen: Int): ByteArray {
    require(bodyLen >= 0) { "bodyLen must be non-negative, got $bodyLen" }
    val header = ByteArray(SessionConstants.SESSION_FRAME_HEADER_SIZE)
    header[0] = (type and 0xFF).toByte()
    header[1] = SessionConstants.SESSION_FRAME_VERSION.toByte()
    writeU32Be(header, 2, bodyLen.toLong())
    return header
  }

  fun encodeRecordFrame(ciphertextWithTag: ByteArray): ByteArray {
    require(ciphertextWithTag.size in SessionConstants.RECORD_BODY_MIN..SessionConstants.RECORD_BODY_MAX) {
      "RECORD body length ${ciphertextWithTag.size} outside ${SessionConstants.RECORD_BODY_MIN}..${SessionConstants.RECORD_BODY_MAX}"
    }
    val out = ByteArray(SessionConstants.SESSION_FRAME_HEADER_SIZE + ciphertextWithTag.size)
    val header = buildSessionHeader(SessionFrameType.RECORD, ciphertextWithTag.size)
    header.copyInto(out, destinationOffset = 0)
    ciphertextWithTag.copyInto(out, destinationOffset = SessionConstants.SESSION_FRAME_HEADER_SIZE)
    return out
  }

  /**
   * Decodes a full session wire frame (HS1=16, HS2=17, HS3=18, RECORD=19).
   * Mirrors src/core/session/frames.ts validation order and reason strings exactly.
   * Never throws on untrusted input.
   */
  fun decodeSessionFrame(bytes: ByteArray): DecodeSessionFrameResult {
    if (bytes.size < SessionConstants.SESSION_FRAME_HEADER_SIZE) {
      return DecodeSessionFrameResult.Err(SessionFrameErrorReason.BAD_LENGTH)
    }

    val type = bytes[0].toInt() and 0xFF
    val version = bytes[1].toInt() and 0xFF
    val bodyLen = readU32Be(bytes, 2)

    if (version != SessionConstants.SESSION_FRAME_VERSION) {
      return DecodeSessionFrameResult.Err(SessionFrameErrorReason.BAD_VERSION)
    }
    if (
      type != SessionFrameType.HS1 &&
      type != SessionFrameType.HS2 &&
      type != SessionFrameType.HS3 &&
      type != SessionFrameType.RECORD
    ) {
      return DecodeSessionFrameResult.Err(SessionFrameErrorReason.BAD_TYPE)
    }
    if (bodyLen > SessionConstants.RECORD_BODY_MAX.toLong()) {
      return DecodeSessionFrameResult.Err(SessionFrameErrorReason.FRAME_TOO_LARGE)
    }

    val expectedTotal = SessionConstants.SESSION_FRAME_HEADER_SIZE + bodyLen.toInt()
    if (bytes.size < expectedTotal) {
      return DecodeSessionFrameResult.Err(SessionFrameErrorReason.BAD_LENGTH)
    }
    if (bytes.size > expectedTotal) {
      return DecodeSessionFrameResult.Err(SessionFrameErrorReason.TRAILING_BYTES)
    }

    val header = bytes.copyOfRange(0, SessionConstants.SESSION_FRAME_HEADER_SIZE)
    val body = bytes.copyOfRange(SessionConstants.SESSION_FRAME_HEADER_SIZE, bytes.size)

    return when (type) {
      SessionFrameType.HS1 -> decodeHs1Body(body)
      SessionFrameType.HS2 -> decodeHs2Body(body)
      SessionFrameType.HS3 -> decodeHs3Body(body)
      SessionFrameType.RECORD -> decodeRecordBody(body, header)
      else -> DecodeSessionFrameResult.Err(SessionFrameErrorReason.BAD_TYPE)
    }
  }

  private fun decodeHs1Body(body: ByteArray): DecodeSessionFrameResult {
    if (body.size < SessionConstants.HS1_BODY_SIZE) {
      return DecodeSessionFrameResult.Err(SessionFrameErrorReason.BAD_LENGTH)
    }
    if (body.size > SessionConstants.HS1_BODY_SIZE) {
      return DecodeSessionFrameResult.Err(SessionFrameErrorReason.TRAILING_BYTES)
    }
    val version = body[0].toInt() and 0xFF
    if (version != SessionConstants.HANDSHAKE_PROTOCOL_VERSION) {
      return DecodeSessionFrameResult.Err(SessionFrameErrorReason.BAD_VERSION)
    }
    return DecodeSessionFrameResult.Ok(DecodedSessionFrame.Hs1(body))
  }

  private fun decodeHs2Body(body: ByteArray): DecodeSessionFrameResult {
    if (body.size < SessionConstants.HS2_FIXED_OVERHEAD + SessionConstants.CERT_MIN_WIRE_SIZE) {
      return DecodeSessionFrameResult.Err(SessionFrameErrorReason.BAD_LENGTH)
    }
    if (body.size > SessionConstants.HS2_FIXED_OVERHEAD + SessionConstants.CERT_MAX_WIRE_SIZE) {
      return DecodeSessionFrameResult.Err(SessionFrameErrorReason.FRAME_TOO_LARGE)
    }
    val certLenR = readU16Be(body, 64)
    if (certLenR !in SessionConstants.CERT_MIN_WIRE_SIZE..SessionConstants.CERT_MAX_WIRE_SIZE) {
      return DecodeSessionFrameResult.Err(SessionFrameErrorReason.BAD_CERT_LEN)
    }
    val expected = SessionConstants.HS2_FIXED_OVERHEAD + certLenR
    if (body.size < expected) {
      return DecodeSessionFrameResult.Err(SessionFrameErrorReason.BAD_LENGTH)
    }
    if (body.size > expected) {
      return DecodeSessionFrameResult.Err(SessionFrameErrorReason.TRAILING_BYTES)
    }
    return DecodeSessionFrameResult.Ok(DecodedSessionFrame.Hs2(body))
  }

  private fun decodeHs3Body(body: ByteArray): DecodeSessionFrameResult {
    if (body.size < SessionConstants.HS3_FIXED_OVERHEAD + SessionConstants.CERT_MIN_WIRE_SIZE) {
      return DecodeSessionFrameResult.Err(SessionFrameErrorReason.BAD_LENGTH)
    }
    if (body.size > SessionConstants.HS3_FIXED_OVERHEAD + SessionConstants.CERT_MAX_WIRE_SIZE) {
      return DecodeSessionFrameResult.Err(SessionFrameErrorReason.FRAME_TOO_LARGE)
    }
    val certLenI = readU16Be(body, 0)
    if (certLenI !in SessionConstants.CERT_MIN_WIRE_SIZE..SessionConstants.CERT_MAX_WIRE_SIZE) {
      return DecodeSessionFrameResult.Err(SessionFrameErrorReason.BAD_CERT_LEN)
    }
    val expected = SessionConstants.HS3_FIXED_OVERHEAD + certLenI
    if (body.size < expected) {
      return DecodeSessionFrameResult.Err(SessionFrameErrorReason.BAD_LENGTH)
    }
    if (body.size > expected) {
      return DecodeSessionFrameResult.Err(SessionFrameErrorReason.TRAILING_BYTES)
    }
    return DecodeSessionFrameResult.Ok(DecodedSessionFrame.Hs3(body))
  }

  private fun decodeRecordBody(body: ByteArray, header: ByteArray): DecodeSessionFrameResult {
    if (header.size != SessionConstants.SESSION_FRAME_HEADER_SIZE) {
      return DecodeSessionFrameResult.Err(SessionFrameErrorReason.BAD_LENGTH)
    }
    if (body.size < SessionConstants.RECORD_BODY_MIN) {
      return DecodeSessionFrameResult.Err(SessionFrameErrorReason.BAD_LENGTH)
    }
    if (body.size > SessionConstants.RECORD_BODY_MAX) {
      return DecodeSessionFrameResult.Err(SessionFrameErrorReason.FRAME_TOO_LARGE)
    }
    return DecodeSessionFrameResult.Ok(
      DecodedSessionFrame.Record(
        RecordFrameBody(
          header = header,
          ciphertextWithTag = body
        )
      )
    )
  }
}
