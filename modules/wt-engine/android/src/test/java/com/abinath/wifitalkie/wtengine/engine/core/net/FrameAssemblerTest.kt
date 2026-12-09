package com.abinath.wifitalkie.wtengine.engine.core.net

import com.abinath.wifitalkie.wtengine.engine.core.session.SessionConstants
import com.abinath.wifitalkie.wtengine.engine.core.session.SessionFrameErrorReason
import com.abinath.wifitalkie.wtengine.engine.core.session.SessionFrameType
import com.abinath.wifitalkie.wtengine.engine.core.session.SessionFrames
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class FrameAssemblerTest {
  private fun makeRawFrame(type: Int, bodyLen: Int, fillByte: Byte): ByteArray {
    val header = SessionFrames.buildSessionHeader(type, bodyLen)
    val out = ByteArray(header.size + bodyLen)
    header.copyInto(out, 0)
    for (i in header.size until out.size) {
      out[i] = ((fillByte.toInt() + i) and 0xFF).toByte()
    }
    return out
  }

  @Test
  fun thousandSeededRandomChunkingsOfMultiFrameStreamProduceIdenticalFrames() {
    val expectedFrames = listOf(
      makeRawFrame(SessionFrameType.RECORD, SessionConstants.RECORD_BODY_MIN, 0x11),
      makeRawFrame(SessionFrameType.RECORD, 64, 0x22),
      makeRawFrame(SessionFrameType.RECORD, 513, 0x33),
      makeRawFrame(SessionFrameType.RECORD, SessionConstants.RECORD_BODY_MAX, 0x44)
    )
    val totalLen = expectedFrames.sumOf { it.size }
    val stream = ByteArray(totalLen)
    var off = 0
    for (f in expectedFrames) {
      f.copyInto(stream, off)
      off += f.size
    }

    // 1. Extreme 1-byte chunking (splits every header and body byte)
    run {
      val asm = FrameAssembler(LinkPhase.ESTABLISHED)
      val got = mutableListOf<ByteArray>()
      for (i in stream.indices) {
        val res = asm.push(byteArrayOf(stream[i]))
        assertTrue(res is FrameAssembleResult.Frames)
        got.addAll((res as FrameAssembleResult.Frames).frames)
      }
      assertEquals(0, asm.bufferedBytes)
      assertEquals(expectedFrames.size, got.size)
      for (i in expectedFrames.indices) {
        assertArrayEquals(expectedFrames[i], got[i])
      }
    }

    // 2. 1,000 seeded random chunkings (header splits, cross-frame chunks, zero-length pushes)
    var state = 0x5754_4652_414D_0001L
    fun nextLong(): Long {
      state += -0x61c8864680b583ebL
      var z = state
      z = (z xor (z ushr 30)) * -0x40a7b892e31b1a47L
      z = (z xor (z ushr 27)) * -0x6b2fb644ecceee15L
      return z xor (z ushr 31)
    }

    for (trial in 0 until 1_000) {
      val asm = FrameAssembler(LinkPhase.ESTABLISHED)
      val got = mutableListOf<ByteArray>()
      var pos = 0
      while (pos < stream.size) {
        val maxChunk = if ((trial and 3) == 0) 11 else 4096
        val chunkLen = ((nextLong() ushr 1) % maxChunk.toLong()).toInt()
        val take = minOf(chunkLen, stream.size - pos)
        val chunk = stream.copyOfRange(pos, pos + take)
        pos += take
        val res = asm.push(chunk)
        assertTrue("trial=$trial got $res", res is FrameAssembleResult.Frames)
        got.addAll((res as FrameAssembleResult.Frames).frames)
      }
      assertEquals("trial=$trial buffered", 0, asm.bufferedBytes)
      assertEquals("trial=$trial count", expectedFrames.size, got.size)
      for (i in expectedFrames.indices) {
        assertArrayEquals("trial=$trial frame=$i", expectedFrames[i], got[i])
      }
    }
  }

  @Test
  fun oversizeLengthRejectedImmediatelyAfterHeaderWithoutBufferingBody() {
    // RECORD declaring 1 GiB body
    val giantHeader = SessionFrames.buildSessionHeader(SessionFrameType.RECORD, 1_000_000_000)
    val asm = FrameAssembler(LinkPhase.ESTABLISHED)
    // Feed first 5 bytes: buffered, not fatal yet
    assertEquals(FrameAssembleResult.Frames(emptyList()), asm.push(giantHeader.copyOfRange(0, 5)))
    assertFalse(asm.isFatal)
    assertEquals(5, asm.bufferedBytes)

    // 6th byte completes header -> immediate FRAME_TOO_LARGE, 0 body allocated, buffer released
    val res = asm.push(byteArrayOf(giantHeader[5]))
    assertEquals(FrameAssembleResult.Fatal(SessionFrameErrorReason.FRAME_TOO_LARGE), res)
    assertTrue(asm.isFatal)
    assertEquals(0, asm.bufferedBytes)
    assertEquals(0, asm.peakAllocatedBodyBytes)

    // Subsequent pushes are ignored and keep returning Fatal
    val validRecord = makeRawFrame(SessionFrameType.RECORD, 32, 0x05)
    assertEquals(FrameAssembleResult.Fatal(SessionFrameErrorReason.FRAME_TOO_LARGE), asm.push(validRecord))
    assertEquals(0, asm.bufferedBytes)

    // Also test just-over-cap for RECORD (16,402) and HS2 (334)
    val overRec = FrameAssembler(LinkPhase.ESTABLISHED)
    assertEquals(
      FrameAssembleResult.Fatal(SessionFrameErrorReason.FRAME_TOO_LARGE),
      overRec.push(SessionFrames.buildSessionHeader(SessionFrameType.RECORD, SessionConstants.RECORD_BODY_MAX + 1))
    )
    assertEquals(0, overRec.peakAllocatedBodyBytes)

    val overHs2 = FrameAssembler(LinkPhase.HANDSHAKE)
    assertEquals(
      FrameAssembleResult.Fatal(SessionFrameErrorReason.FRAME_TOO_LARGE),
      overHs2.push(
        SessionFrames.buildSessionHeader(
          SessionFrameType.HS2,
          SessionConstants.HS2_FIXED_OVERHEAD + SessionConstants.CERT_MAX_WIRE_SIZE + 1
        )
      )
    )
    assertEquals(0, overHs2.peakAllocatedBodyBytes)
  }

  @Test
  fun phaseFilterAndUnknownTypeOrVersionAreFatal() {
    // HANDSHAKE accepts HS1, HS2, HS3
    val hsAsm = FrameAssembler(LinkPhase.HANDSHAKE)
    val hs1 = makeRawFrame(SessionFrameType.HS1, SessionConstants.HS1_BODY_SIZE, 0x01)
    val hs2 = makeRawFrame(SessionFrameType.HS2, SessionConstants.HS2_FIXED_OVERHEAD + 180, 0x02)
    val hs3 = makeRawFrame(SessionFrameType.HS3, SessionConstants.HS3_FIXED_OVERHEAD + 180, 0x03)
    assertEquals(1, (hsAsm.push(hs1) as FrameAssembleResult.Frames).frames.size)
    assertEquals(1, (hsAsm.push(hs2) as FrameAssembleResult.Frames).frames.size)
    assertEquals(1, (hsAsm.push(hs3) as FrameAssembleResult.Frames).frames.size)

    // RECORD during HANDSHAKE -> fatal BAD_TYPE
    val recDuringHs = FrameAssembler(LinkPhase.HANDSHAKE)
    assertEquals(
      FrameAssembleResult.Fatal(SessionFrameErrorReason.BAD_TYPE),
      recDuringHs.push(makeRawFrame(SessionFrameType.RECORD, 32, 0x09))
    )
    assertTrue(recDuringHs.isFatal)

    // Transition HANDSHAKE -> ESTABLISHED accepts RECORD, rejects HS1/HS2/HS3
    hsAsm.transitionToEstablished()
    assertEquals(LinkPhase.ESTABLISHED, hsAsm.phase)
    assertEquals(
      1,
      (hsAsm.push(makeRawFrame(SessionFrameType.RECORD, 32, 0x0A)) as FrameAssembleResult.Frames).frames.size
    )
    for (hsFrame in listOf(hs1, hs2, hs3)) {
      val estAsm = FrameAssembler(LinkPhase.ESTABLISHED)
      assertEquals(
        FrameAssembleResult.Fatal(SessionFrameErrorReason.BAD_TYPE),
        estAsm.push(hsFrame)
      )
      assertTrue(estAsm.isFatal)
      assertEquals(0, estAsm.bufferedBytes)
    }

    // Bad version -> BAD_VERSION
    val badVer = SessionFrames.buildSessionHeader(SessionFrameType.RECORD, 32).apply { this[1] = 2 }
    assertEquals(
      FrameAssembleResult.Fatal(SessionFrameErrorReason.BAD_VERSION),
      FrameAssembler(LinkPhase.ESTABLISHED).push(badVer)
    )

    // Unknown type (e.g. sync type 1) -> BAD_TYPE
    val unknownType = SessionFrames.buildSessionHeader(1, 32)
    assertEquals(
      FrameAssembleResult.Fatal(SessionFrameErrorReason.BAD_TYPE),
      FrameAssembler(LinkPhase.HANDSHAKE).push(unknownType)
    )

    // Under-minimum body length -> BAD_LENGTH
    val tinyRec = SessionFrames.buildSessionHeader(SessionFrameType.RECORD, SessionConstants.RECORD_BODY_MIN - 1)
    assertEquals(
      FrameAssembleResult.Fatal(SessionFrameErrorReason.BAD_LENGTH),
      FrameAssembler(LinkPhase.ESTABLISHED).push(tinyRec)
    )
  }

  @Test
  fun fuzz10000RandomByteStreamsNeverThrows() {
    var state = 0x5754_4655_5A5A_0002L
    fun nextLong(): Long {
      state += -0x61c8864680b583ebL
      var z = state
      z = (z xor (z ushr 30)) * -0x40a7b892e31b1a47L
      z = (z xor (z ushr 27)) * -0x6b2fb644ecceee15L
      return z xor (z ushr 31)
    }

    for (i in 0 until 10_000) {
      val phase = if ((i and 1) == 0) LinkPhase.HANDSHAKE else LinkPhase.ESTABLISHED
      val asm = FrameAssembler(phase)
      val len = ((nextLong() ushr 1) % 256L).toInt()
      val bytes = ByteArray(len) { ((nextLong() ushr 1) and 0xFFL).toByte() }
      if ((i and 7) == 0 && len >= 6) {
        bytes[0] = (if (phase == LinkPhase.HANDSHAKE) SessionFrameType.HS1 else SessionFrameType.RECORD).toByte()
        bytes[1] = SessionConstants.SESSION_FRAME_VERSION.toByte()
      }
      val split = if (len > 1) ((nextLong() ushr 1) % len.toLong()).toInt() else 0
      asm.push(bytes.copyOfRange(0, split))
      asm.push(bytes.copyOfRange(split, len))
      if (asm.isFatal) {
        assertEquals(0, asm.bufferedBytes)
      }
    }
  }
}
