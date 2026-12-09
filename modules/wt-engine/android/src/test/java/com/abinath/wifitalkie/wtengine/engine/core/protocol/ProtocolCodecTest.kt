package com.abinath.wifitalkie.wtengine.engine.core.protocol

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProtocolCodecTest {
  private fun loadResourceText(name: String): String {
    val stream = requireNotNull(javaClass.getResourceAsStream(name)) {
      "Missing test resource $name (check build.gradle test.resources.srcDirs)"
    }
    return stream.bufferedReader(Charsets.UTF_8).use { it.readText() }
  }

  @Test
  fun validVectorsFromPacketsJsonEncodeAndDecodeExactly() {
    val root = Json.parseToJsonElement(loadResourceText("/packets.json")).jsonObject
    val validArray = root.getValue("valid").jsonArray
    assertEquals(9, validArray.size)

    val names = mutableSetOf<String>()
    for (entryElem in validArray) {
      val entry = entryElem.jsonObject
      val name = entry.getValue("name").jsonPrimitive.content
      names.add(name)
      val expectedHex = entry.getValue("hex").jsonPrimitive.content
      val expectedBytes = ProtocolHelpers.hexToBytes(expectedHex)

      val pktObj = entry.getValue("packet").jsonObject
      val typeStr = pktObj.getValue("type").jsonPrimitive.content
      val hdrObj = pktObj.getValue("header").jsonObject
      val header = CommonHeader(
        flags = hdrObj.getValue("flags").jsonPrimitive.int,
        senderShortId = ProtocolHelpers.hexToBytes(hdrObj.getValue("senderShortIdHex").jsonPrimitive.content),
        roomId = hdrObj.getValue("roomId").jsonPrimitive.long,
        keyEpoch = hdrObj.getValue("keyEpoch").jsonPrimitive.int,
        sessionId = hdrObj.getValue("sessionId").jsonPrimitive.long
      )
      val secure = pktObj["secure"]?.jsonPrimitive?.boolean == true
      val tagHex = pktObj["tagHex"]?.jsonPrimitive?.content
      val tag = tagHex?.let { ProtocolHelpers.hexToBytes(it) }

      val packet: ProtocolPacket = if (typeStr == "VOICE") {
        VoicePacket(
          header = header,
          seq = pktObj.getValue("seq").jsonPrimitive.long,
          timestamp = pktObj.getValue("timestamp").jsonPrimitive.long,
          codec = pktObj.getValue("codec").jsonPrimitive.int,
          payload = ProtocolHelpers.hexToBytes(pktObj.getValue("payloadHex").jsonPrimitive.content),
          secure = secure,
          tag = tag
        )
      } else {
        FloorPacket(
          header = header,
          action = pktObj.getValue("action").jsonPrimitive.int,
          priority = pktObj.getValue("priority").jsonPrimitive.int,
          floorSeq = pktObj.getValue("floorSeq").jsonPrimitive.int,
          seq = pktObj.getValue("seq").jsonPrimitive.long,
          secure = secure,
          tag = tag
        )
      }

      // 1. Encode matches vector hex byte-for-byte
      val encoded = ProtocolCodec.encode(packet)
      assertEquals("Encode mismatch on $name", expectedHex, ProtocolHelpers.bytesToHex(encoded))

      // 2. Decode matches every field
      val decoded = ProtocolCodec.decode(expectedBytes)
      assertTrue("Expected Ok decode on $name, got $decoded", decoded is DecodeResult.Ok)
      val okPacket = (decoded as DecodeResult.Ok).packet
      assertEquals("Header mismatch on $name", header, okPacket.header)
      assertEquals("Secure flag mismatch on $name", secure, okPacket.secure)
      if (tagHex != null) {
        assertNotNull("Expected tag on $name", okPacket.tag)
        assertEquals("Tag hex mismatch on $name", tagHex, ProtocolHelpers.bytesToHex(okPacket.tag!!))
      } else {
        assertNull("Expected null tag on $name", okPacket.tag)
      }
      assertEquals("Decoded packet mismatch on $name", packet, okPacket)
    }

    // Explicitly assert the two independent hand-computed vectors were executed
    assertTrue(names.contains("independent_floor_start"))
    assertTrue(names.contains("independent_voice"))
  }

  @Test
  fun malformedVectorsFromPacketsJsonRejectedWithExpectedReason() {
    val root = Json.parseToJsonElement(loadResourceText("/packets.json")).jsonObject
    val malformedArray = root.getValue("malformed").jsonArray
    assertEquals(22, malformedArray.size)

    for (entryElem in malformedArray) {
      val entry = entryElem.jsonObject
      val name = entry.getValue("name").jsonPrimitive.content
      val bytes = ProtocolHelpers.hexToBytes(entry.getValue("hex").jsonPrimitive.content)
      val expectReason = DecodeErrorReason.valueOf(entry.getValue("expectReason").jsonPrimitive.content)

      val result = ProtocolCodec.decode(bytes)
      assertEquals("Malformed mismatch on $name", DecodeResult.Err(expectReason), result)
    }
  }

  @Test
  fun boundarySizesAndMaxUnsignedFields() {
    val headerPlain = CommonHeader(
      flags = PacketFlags.NONE,
      senderShortId = ProtocolHelpers.hexToBytes("8001020304050607"),
      roomId = 0xFFFFFFFFL,
      keyEpoch = 0xFF,
      sessionId = 0xFFFFFFFFL
    )

    // Max plaintext VOICE payload = 1168 (total 1200)
    val maxPlainVoice = VoicePacket(
      header = headerPlain,
      seq = 0xFFFFFFFFL,
      timestamp = 0xFFFFFFFFL,
      codec = AudioCodec.OPUS_16KHZ_MONO_20MS,
      payload = ByteArray(ProtocolConstants.MAX_VOICE_PAYLOAD_BYTES) { (it and 0xFF).toByte() }
    )
    val plainBytes = ProtocolCodec.encode(maxPlainVoice)
    assertEquals(ProtocolConstants.MAX_UDP_PAYLOAD_BYTES, plainBytes.size)
    assertEquals(DecodeResult.Ok(maxPlainVoice), ProtocolCodec.decode(plainBytes))

    // Max SECURE VOICE payload = 1152 + 16-byte tag (total 1200)
    val maxSecureVoice = VoicePacket(
      header = headerPlain.copy(flags = PacketFlags.SECURE),
      seq = 0xFFFFFFFFL,
      timestamp = 0xFFFFFFFFL,
      codec = AudioCodec.OPUS_16KHZ_MONO_20MS,
      payload = ByteArray(ProtocolConstants.MAX_SECURE_VOICE_PAYLOAD_BYTES) { ((it * 7) and 0xFF).toByte() },
      secure = true,
      tag = ByteArray(ProtocolConstants.AEAD_TAG_SIZE) { (0xA0 + it).toByte() }
    )
    val secureBytes = ProtocolCodec.encode(maxSecureVoice)
    assertEquals(ProtocolConstants.MAX_UDP_PAYLOAD_BYTES, secureBytes.size)
    assertEquals(DecodeResult.Ok(maxSecureVoice), ProtocolCodec.decode(secureBytes))

    // 1201 bytes -> PACKET_TOO_LARGE
    val oversized = ByteArray(ProtocolConstants.MAX_UDP_PAYLOAD_BYTES + 1)
    oversized[0] = ProtocolConstants.PROTOCOL_MAGIC.toByte()
    oversized[1] = ProtocolConstants.PROTOCOL_VERSION.toByte()
    assertEquals(DecodeResult.Err(DecodeErrorReason.PACKET_TOO_LARGE), ProtocolCodec.decode(oversized))
  }

  @Test
  fun serialNumberWraparoundAndExactHalfSpace() {
    // 32-bit unsigned isNewer
    assertFalse(ProtocolHelpers.isNewer(0L, 0L))
    assertFalse(ProtocolHelpers.isNewer(42L, 42L))
    assertTrue(ProtocolHelpers.isNewer(1L, 0L))
    assertFalse(ProtocolHelpers.isNewer(0L, 1L))
    assertTrue(ProtocolHelpers.isNewer(0L, 0xFFFFFFFFL))
    assertFalse(ProtocolHelpers.isNewer(0xFFFFFFFFL, 0L))
    assertTrue(ProtocolHelpers.isNewer(5L, 0xFFFFFFFEL))
    assertTrue(ProtocolHelpers.isNewer(0x7FFFFFFFL, 0L))
    // Exact half-space 0x80000000 is ambiguous -> must return false
    assertFalse(ProtocolHelpers.isNewer(0x80000000L, 0L))
    assertFalse(ProtocolHelpers.isNewer(0L, 0x80000000L))
    assertFalse(ProtocolHelpers.isNewer(0x80000005L, 5L))

    // 16-bit unsigned isNewerU16
    assertFalse(ProtocolHelpers.isNewerU16(0, 0))
    assertTrue(ProtocolHelpers.isNewerU16(1, 0))
    assertTrue(ProtocolHelpers.isNewerU16(0, 65535))
    assertFalse(ProtocolHelpers.isNewerU16(65535, 0))
    assertTrue(ProtocolHelpers.isNewerU16(0x7FFF, 0))
    assertFalse(ProtocolHelpers.isNewerU16(0x8000, 0))
    assertFalse(ProtocolHelpers.isNewerU16(0, 0x8000))
  }

  @Test
  fun unsignedByteComparisonHandlesSignedJvmBoundary0x80Vs0x7F() {
    val high = ProtocolHelpers.hexToBytes("8000000000000000")
    val low = ProtocolHelpers.hexToBytes("7f00000000000000")

    // Unsigned: 0x7F (127) < 0x80 (128). Signed byte comparison would get this backwards!
    assertEquals(-1, ProtocolHelpers.compareBytes(low, high))
    assertEquals(1, ProtocolHelpers.compareBytes(high, low))
    assertEquals(0, ProtocolHelpers.compareBytes(high, high.copyOf()))
    assertFalse(ProtocolHelpers.bytesEqual(low, high))
    assertTrue(ProtocolHelpers.bytesEqual(high, high.copyOf()))

    val ff = ProtocolHelpers.hexToBytes("ff00000000000000")
    val zero = ProtocolHelpers.hexToBytes("0000000000000000")
    assertEquals(-1, ProtocolHelpers.compareBytes(zero, ff))
    assertEquals(1, ProtocolHelpers.compareBytes(ff, zero))
  }

  @Test
  fun seededFuzzAndPrefixLengthsNeverThrowOnDecode() {
    // Explicit deterministic SplitMix64 PRNG (no unseeded Random)
    var state = 0x5754_5052_4F54_4F01L
    fun nextLong(): Long {
      state += -0x61c8864680b583ebL
      var z = state
      z = (z xor (z ushr 30)) * -0x40a7b892e31b1a47L
      z = (z xor (z ushr 27)) * -0x6b2fb644ecceee15L
      return z xor (z ushr 31)
    }

    fun nextInt(bound: Int): Int = ((nextLong() ushr 1) % bound.toLong()).toInt()

    // 1. All lengths 0..64 starting with valid magic 0x57 (and version/type combinations)
    for (len in 0..64) {
      val buf = ByteArray(len) { (nextLong() and 0xFFL).toByte() }
      if (len >= 1) buf[0] = ProtocolConstants.PROTOCOL_MAGIC.toByte()
      ProtocolCodec.decode(buf)

      if (len >= 3) {
        buf[1] = ProtocolConstants.PROTOCOL_VERSION.toByte()
        buf[2] = PacketType.VOICE.toByte()
        ProtocolCodec.decode(buf)

        buf[2] = PacketType.FLOOR.toByte()
        ProtocolCodec.decode(buf)
      }
    }

    // 2. 10,000 seeded random byte arrays across lengths 0..1300
    var okCount = 0
    var errCount = 0
    for (i in 0 until 10_000) {
      val len = nextInt(1301)
      val buf = ByteArray(len)
      var idx = 0
      while (idx < len) {
        var r = nextLong()
        var k = 0
        while (k < 8 && idx < len) {
          buf[idx] = (r and 0xFFL).toByte()
          r = r ushr 8
          idx += 1
          k += 1
        }
      }
      // Bias 25% of inputs with valid magic/version to exercise deep parser paths
      if ((i and 3) == 0 && len >= 4) {
        buf[0] = ProtocolConstants.PROTOCOL_MAGIC.toByte()
        buf[1] = ProtocolConstants.PROTOCOL_VERSION.toByte()
        buf[2] = if ((i and 4) == 0) PacketType.VOICE.toByte() else PacketType.FLOOR.toByte()
        buf[3] = (if ((i and 8) == 0) PacketFlags.NONE else PacketFlags.SECURE).toByte()
      }

      when (ProtocolCodec.decode(buf)) {
        is DecodeResult.Ok -> okCount += 1
        is DecodeResult.Err -> errCount += 1
      }
    }

    assertEquals(10_000, okCount + errCount)
    assertTrue("Expected malformed inputs in fuzz run", errCount > 9_000)
  }
}
