package com.abinath.wifitalkie.wtengine.engine.core.session

import com.abinath.wifitalkie.wtengine.engine.core.crypto.Aead
import com.abinath.wifitalkie.wtengine.engine.core.crypto.AeadResult
import com.abinath.wifitalkie.wtengine.engine.core.crypto.Hkdf
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolHelpers
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SecureChannelTest {
  private fun loadResourceText(name: String): String {
    val stream = requireNotNull(javaClass.getResourceAsStream(name)) {
      "Missing test resource $name"
    }
    return stream.bufferedReader(Charsets.UTF_8).use { it.readText() }
  }

  private fun buildPatternMessage(len: Int, seedByte: Int): ByteArray =
    ByteArray(len) { i -> ((seedByte + i * 31) and 0xFF).toByte() }

  private fun craftRawRecord(key: ByteArray, counter: Long, flag: Int, chunk: ByteArray): ByteArray {
    val plaintext = ByteArray(1 + chunk.size)
    plaintext[0] = (flag and 0xFF).toByte()
    chunk.copyInto(plaintext, destinationOffset = 1)
    val header = SessionFrames.buildSessionHeader(SessionFrameType.RECORD, plaintext.size + 16)
    val nonce = SecureChannel.buildRecordNonce(counter)
    val sealed = (Aead.seal(key, nonce, plaintext, header) as AeadResult.Ok).bytes
    return SessionFrames.encodeRecordFrame(sealed)
  }

  @Test
  fun sessionJsonRecordVectorsAndAllFourMalformedFramesPass() {
    val root = Json.parseToJsonElement(loadResourceText("/session.json")).jsonObject
    val hs = root.getValue("handshake").jsonObject
    val kI2R = ProtocolHelpers.hexToBytes(hs.getValue("kI2RHex").jsonPrimitive.content)
    val kR2I = ProtocolHelpers.hexToBytes(hs.getValue("kR2IHex").jsonPrimitive.content)

    val initChan = SecureChannel(sendKey = kI2R, recvKey = kR2I)
    val respChan = SecureChannel(sendKey = kR2I, recvKey = kI2R)

    val records = root.getValue("records").jsonObject

    // 1. Single-fragment record (counter 0)
    val single = records.getValue("singleFragment").jsonObject
    val singleMsg = ProtocolHelpers.hexToBytes(single.getValue("messageHex").jsonPrimitive.content)
    val sealedSingle = initChan.seal(singleMsg)
    assertTrue(sealedSingle is SealResult.Ok)
    val singleFrames = (sealedSingle as SealResult.Ok).frames
    assertEquals(1, singleFrames.size)
    assertEquals(single.getValue("frameHex").jsonPrimitive.content, ProtocolHelpers.bytesToHex(singleFrames[0]))
    val openedSingle = respChan.open(singleFrames[0])
    assertEquals(OpenResult.Opened(singleMsg), openedSingle)

    // 2. Two-fragment record (16,385 bytes, counters 1 and 2)
    val two = records.getValue("twoFragment").jsonObject
    val twoMsg = ProtocolHelpers.hexToBytes(two.getValue("messageHex").jsonPrimitive.content)
    val twoExpectedFrames = two.getValue("frames").jsonArray
    val sealedTwo = initChan.seal(twoMsg)
    assertTrue(sealedTwo is SealResult.Ok)
    val twoFrames = (sealedTwo as SealResult.Ok).frames
    assertEquals(2, twoFrames.size)
    assertEquals(twoExpectedFrames[0].jsonObject.getValue("frameHex").jsonPrimitive.content, ProtocolHelpers.bytesToHex(twoFrames[0]))
    assertEquals(twoExpectedFrames[1].jsonObject.getValue("frameHex").jsonPrimitive.content, ProtocolHelpers.bytesToHex(twoFrames[1]))
    assertEquals(OpenResult.Pending, respChan.open(twoFrames[0]))
    assertEquals(OpenResult.Opened(twoMsg), respChan.open(twoFrames[1]))
    assertEquals(3L, initChan.sendCounter)
    assertEquals(3L, respChan.recvCounter)

    // 3. All 4 malformed frames
    val malformed = root.getValue("malformed").jsonArray
    assertEquals(4, malformed.size)
    for (elem in malformed) {
      val m = elem.jsonObject
      val name = m.getValue("name").jsonPrimitive.content
      val raw = ProtocolHelpers.hexToBytes(m.getValue("frameHex").jsonPrimitive.content)
      val expect = SessionFrameErrorReason.valueOf(m.getValue("expectReason").jsonPrimitive.content)
      assertEquals("malformed $name", DecodeSessionFrameResult.Err(expect), SessionFrames.decodeSessionFrame(raw))
    }
  }

  @Test
  fun envelopeRandomJsonAll40RecordCasesPass() {
    val root = Json.parseToJsonElement(loadResourceText("/envelope_random.json")).jsonObject
    val records = root.getValue("records").jsonArray
    assertEquals(40, records.size)
    val dummyKey = ByteArray(32)

    for (elem in records) {
      val c = elem.jsonObject
      val id = c.getValue("id").jsonPrimitive.int
      val sendKey = ProtocolHelpers.hexToBytes(c.getValue("sendKeyHex").jsonPrimitive.content)
      val initCounter = c.getValue("initialCounter").jsonPrimitive.long
      val msgLen = c.getValue("messageLen").jsonPrimitive.int
      val frameCount = c.getValue("frameCount").jsonPrimitive.int

      val message = if (c.containsKey("messageHex")) {
        ProtocolHelpers.hexToBytes(c.getValue("messageHex").jsonPrimitive.content)
      } else {
        val seed = c.getValue("messageSeed").jsonPrimitive.int
        val msg = buildPatternMessage(msgLen, seed)
        assertEquals("messageSha256 id=$id", c.getValue("messageSha256Hex").jsonPrimitive.content, ProtocolHelpers.bytesToHex(Hkdf.sha256(msg)))
        msg
      }

      val sender = SecureChannel(sendKey = sendKey, recvKey = dummyKey, initialSendCounter = initCounter)
      val receiver = SecureChannel(sendKey = dummyKey, recvKey = sendKey, initialRecvCounter = initCounter)

      val sealed = sender.seal(message)
      assertTrue("seal failed id=$id", sealed is SealResult.Ok)
      val frames = (sealed as SealResult.Ok).frames
      assertEquals("frameCount id=$id", frameCount, frames.size)

      if (c.containsKey("framesHex")) {
        val expectFrames = c.getValue("framesHex").jsonArray.map { it.jsonPrimitive.content }
        assertEquals("framesHex id=$id", expectFrames, frames.map { ProtocolHelpers.bytesToHex(it) })
      } else {
        val totalBytes = frames.sumOf { it.size }
        val concat = ByteArray(totalBytes)
        var off = 0
        for (f in frames) {
          f.copyInto(concat, destinationOffset = off)
          off += f.size
        }
        assertEquals("framesSha256 id=$id", c.getValue("framesSha256Hex").jsonPrimitive.content, ProtocolHelpers.bytesToHex(Hkdf.sha256(concat)))
      }

      var delivered: ByteArray? = null
      for ((idx, frame) in frames.withIndex()) {
        val res = receiver.open(frame)
        if (idx < frames.size - 1) {
          assertEquals("pending id=$id frame=$idx", OpenResult.Pending, res)
        } else {
          assertTrue("opened id=$id frame=$idx got $res", res is OpenResult.Opened)
          delivered = (res as OpenResult.Opened).message
        }
      }
      assertArrayEquals("roundtrip id=$id", message, delivered)
    }
  }

  @Test
  fun flipEveryByteReorderDuplicateDropAreFatalAndKeepChannelClosed() {
    val k1 = ByteArray(32) { (0x10 + it).toByte() }
    val k2 = ByteArray(32) { (0x50 + it).toByte() }

    // 1. Flip EVERY byte of one RECORD frame
    val baseSender = SecureChannel(k1, k2)
    val frame0 = (baseSender.seal("hello-record".toByteArray()) as SealResult.Ok).frames.single()
    for (byteIdx in frame0.indices) {
      val corrupted = frame0.copyOf()
      corrupted[byteIdx] = (corrupted[byteIdx].toInt() xor 0x01).toByte()
      val r = SecureChannel(k2, k1)
      val res = r.open(corrupted)
      assertTrue("Byte $byteIdx flip should be Fatal, got $res", res is OpenResult.Fatal)
      assertTrue("Channel must be closed after fatal error at byte $byteIdx", r.isClosed)
      assertEquals(OpenResult.Fatal(ChannelErrorReason.CHANNEL_CLOSED), r.open(frame0))
    }

    // 2. Reorder (deliver frame 1 before frame 0)
    run {
      val s = SecureChannel(k1, k2)
      val r = SecureChannel(k2, k1)
      val f0 = (s.seal("msg0".toByteArray()) as SealResult.Ok).frames.single()
      val f1 = (s.seal("msg1".toByteArray()) as SealResult.Ok).frames.single()
      assertEquals(OpenResult.Fatal(ChannelErrorReason.DECRYPT_FAILED), r.open(f1))
      assertTrue(r.isClosed)
      assertEquals(OpenResult.Fatal(ChannelErrorReason.CHANNEL_CLOSED), r.open(f0))
    }

    // 3. Duplicate (deliver frame 0 twice)
    run {
      val s = SecureChannel(k1, k2)
      val r = SecureChannel(k2, k1)
      val f0 = (s.seal("msg0".toByteArray()) as SealResult.Ok).frames.single()
      assertTrue(r.open(f0) is OpenResult.Opened)
      assertEquals(OpenResult.Fatal(ChannelErrorReason.DECRYPT_FAILED), r.open(f0))
      assertTrue(r.isClosed)
      assertEquals(OpenResult.Fatal(ChannelErrorReason.CHANNEL_CLOSED), r.open(f0))
    }

    // 4. Drop frame 0, then deliver frame 1
    run {
      val s = SecureChannel(k1, k2)
      val r = SecureChannel(k2, k1)
      s.seal("msg0".toByteArray())
      val f1 = (s.seal("msg1".toByteArray()) as SealResult.Ok).frames.single()
      assertEquals(OpenResult.Fatal(ChannelErrorReason.DECRYPT_FAILED), r.open(f1))
      assertTrue(r.isClosed)
    }
  }

  @Test
  fun badFlagSequenceReassemblyOverflowCounterLimitAndMessageTooLarge() {
    val k1 = ByteArray(32) { (0x20 + it).toByte() }
    val k2 = ByteArray(32) { (0x70 + it).toByte() }

    // 1. Invalid flag byte (2)
    run {
      val r = SecureChannel(k2, k1)
      val badFlagFrame = craftRawRecord(k1, 0L, 2, byteArrayOf(1, 2, 3))
      assertEquals(OpenResult.Fatal(ChannelErrorReason.BAD_FLAG), r.open(badFlagFrame))
      assertTrue(r.isClosed)
    }

    // 2. MORE flag with empty chunk
    run {
      val r = SecureChannel(k2, k1)
      val emptyMore = craftRawRecord(k1, 0L, SessionConstants.RECORD_FLAG_MORE, ByteArray(0))
      assertEquals(OpenResult.Fatal(ChannelErrorReason.BAD_FLAG), r.open(emptyMore))
      assertTrue(r.isClosed)
    }

    // 3. MORE flag followed by empty FINAL chunk
    run {
      val r = SecureChannel(k2, k1)
      val f0 = craftRawRecord(k1, 0L, SessionConstants.RECORD_FLAG_MORE, byteArrayOf(1, 2, 3))
      val f1 = craftRawRecord(k1, 1L, SessionConstants.RECORD_FLAG_FINAL, ByteArray(0))
      assertEquals(OpenResult.Pending, r.open(f0))
      assertEquals(OpenResult.Fatal(ChannelErrorReason.BAD_FLAG), r.open(f1))
      assertTrue(r.isClosed)
    }

    // 4. Reassembly overflow (> 65,536 bytes across 5 fragments)
    run {
      val r = SecureChannel(k2, k1)
      val chunk16k = ByteArray(SessionConstants.MAX_RECORD_CHUNK) { 0x42 }
      for (i in 0 until 4) {
        val f = craftRawRecord(k1, i.toLong(), SessionConstants.RECORD_FLAG_MORE, chunk16k)
        assertEquals(OpenResult.Pending, r.open(f))
      }
      val overflow = craftRawRecord(k1, 4L, SessionConstants.RECORD_FLAG_FINAL, byteArrayOf(1))
      assertEquals(OpenResult.Fatal(ChannelErrorReason.REASSEMBLY_OVERFLOW), r.open(overflow))
      assertTrue(r.isClosed)
    }

    // 5. Counter limit (exact limit and atomic multi-fragment check)
    run {
      val atLimit = SecureChannel(k1, k2, initialSendCounter = SessionConstants.RECORD_COUNTER_LIMIT)
      assertEquals(SealResult.Err(ChannelErrorReason.COUNTER_LIMIT), atLimit.seal(byteArrayOf(1)))
      assertTrue(atLimit.isClosed)
      assertEquals(SealResult.Err(ChannelErrorReason.CHANNEL_CLOSED), atLimit.seal(byteArrayOf(1)))

      val twoLeft = SecureChannel(k1, k2, initialSendCounter = SessionConstants.RECORD_COUNTER_LIMIT - 2L)
      // 3-fragment message needs 3 counters -> refused atomically without advancing counter
      val res = twoLeft.seal(ByteArray(SessionConstants.MAX_RECORD_CHUNK * 2 + 1))
      assertEquals(SealResult.Err(ChannelErrorReason.COUNTER_LIMIT), res)
      assertEquals(SessionConstants.RECORD_COUNTER_LIMIT - 2L, twoLeft.sendCounter)
      assertTrue(twoLeft.isClosed)

      val recvAtLimit = SecureChannel(k2, k1, initialRecvCounter = SessionConstants.RECORD_COUNTER_LIMIT)
      val dummyFrame = craftRawRecord(k1, SessionConstants.RECORD_COUNTER_LIMIT, 0, byteArrayOf(1))
      assertEquals(OpenResult.Fatal(ChannelErrorReason.COUNTER_LIMIT), recvAtLimit.open(dummyFrame))
      assertTrue(recvAtLimit.isClosed)
    }

    // 6. 65,537-byte message rejected by seal WITHOUT closing channel
    run {
      val s = SecureChannel(k1, k2)
      assertEquals(SealResult.Err(ChannelErrorReason.MESSAGE_TOO_LARGE), s.seal(ByteArray(65_537)))
      assertFalse(s.isClosed)
      assertTrue(s.seal(byteArrayOf(9, 8, 7)) is SealResult.Ok)
    }
  }

  @Test
  fun hundredMessagesEachWayIncludingBoundarySizes() {
    val kI2R = ByteArray(32) { (0x30 + it).toByte() }
    val kR2I = ByteArray(32) { (0x90 + it).toByte() }
    val initChan = SecureChannel(sendKey = kI2R, recvKey = kR2I)
    val respChan = SecureChannel(sendKey = kR2I, recvKey = kI2R)

    val specialSizes = listOf(0, 1, 16_384, 16_385, 65_536)

    for (i in 0 until 100) {
      val size = if (i < specialSizes.size) specialSizes[i] else (i * 197) % 4096
      val msgA = buildPatternMessage(size, i and 0xFF)
      val sealedA = (initChan.seal(msgA) as SealResult.Ok).frames
      var openedA: ByteArray? = null
      for ((idx, frame) in sealedA.withIndex()) {
        val res = respChan.open(frame)
        if (idx < sealedA.size - 1) assertEquals(OpenResult.Pending, res)
        else openedA = (res as OpenResult.Opened).message
      }
      assertArrayEquals("I2R msg $i (len=$size)", msgA, openedA)

      val msgB = buildPatternMessage(size, (i + 77) and 0xFF)
      val sealedB = (respChan.seal(msgB) as SealResult.Ok).frames
      var openedB: ByteArray? = null
      for ((idx, frame) in sealedB.withIndex()) {
        val res = initChan.open(frame)
        if (idx < sealedB.size - 1) assertEquals(OpenResult.Pending, res)
        else openedB = (res as OpenResult.Opened).message
      }
      assertArrayEquals("R2I msg $i (len=$size)", msgB, openedB)
    }
  }
}
