package com.abinath.wifitalkie.wtengine.engine.core.crypto

import com.abinath.wifitalkie.wtengine.engine.core.protocol.AudioCodec
import com.abinath.wifitalkie.wtengine.engine.core.protocol.CommonHeader
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorAction
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorPacket
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorPriority
import com.abinath.wifitalkie.wtengine.engine.core.protocol.PacketFlags
import com.abinath.wifitalkie.wtengine.engine.core.protocol.PacketType
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolCodec
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolConstants
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolHelpers
import com.abinath.wifitalkie.wtengine.engine.core.protocol.VoicePacket
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.Callable
import java.util.concurrent.Executors

class PacketCryptoTest {
  private fun loadResourceText(name: String): String {
    val stream = requireNotNull(javaClass.getResourceAsStream(name)) {
      "Missing test resource $name"
    }
    return stream.bufferedReader(Charsets.UTF_8).use { it.readText() }
  }

  @Test
  fun cryptoJsonPacketAeadVectorsMatchByteForByte() {
    val root = Json.parseToJsonElement(loadResourceText("/crypto.json")).jsonObject
    val pa = root.getValue("packetAead").jsonObject
    val roomKey = ProtocolHelpers.hexToBytes(pa.getValue("roomKeyHex").jsonPrimitive.content)
    val roomId = pa.getValue("roomId").jsonPrimitive.long
    val keyEpoch = pa.getValue("keyEpoch").jsonPrimitive.int
    val shortId = ProtocolHelpers.hexToBytes(pa.getValue("senderShortIdHex").jsonPrimitive.content)
    val sessionId = pa.getValue("sessionId").jsonPrimitive.long

    val voice = pa.getValue("voice").jsonObject
    val voiceSubkey = PacketCrypto.derivePacketSubkey(roomKey, PacketType.VOICE, roomId, keyEpoch, shortId, sessionId)
    assertEquals(voice.getValue("subkeyHex").jsonPrimitive.content, ProtocolHelpers.bytesToHex(voiceSubkey))
    assertEquals(
      voice.getValue("nonceHex").jsonPrimitive.content,
      ProtocolHelpers.bytesToHex(PacketCrypto.buildPacketNonce(voice.getValue("seq").jsonPrimitive.long))
    )

    val voicePlain = ProtocolHelpers.hexToBytes(voice.getValue("plaintextHex").jsonPrimitive.content)
    val sealedVoice = PacketCrypto.sealPacket(
      VoicePacket(
        header = CommonHeader(PacketFlags.SECURE, shortId, roomId, keyEpoch, sessionId),
        seq = voice.getValue("seq").jsonPrimitive.long,
        timestamp = voice.getValue("timestamp").jsonPrimitive.long,
        codec = voice.getValue("codec").jsonPrimitive.int,
        payload = voicePlain
      ),
      roomKey
    )
    assertEquals(voice.getValue("wireHex").jsonPrimitive.content, ProtocolHelpers.bytesToHex(sealedVoice))

    val floor = pa.getValue("floor").jsonObject
    val floorSubkey = PacketCrypto.derivePacketSubkey(roomKey, PacketType.FLOOR, roomId, keyEpoch, shortId, sessionId)
    assertEquals(floor.getValue("subkeyHex").jsonPrimitive.content, ProtocolHelpers.bytesToHex(floorSubkey))
    assertEquals(
      floor.getValue("nonceHex").jsonPrimitive.content,
      ProtocolHelpers.bytesToHex(PacketCrypto.buildPacketNonce(floor.getValue("seq").jsonPrimitive.long))
    )

    val sealedFloor = PacketCrypto.sealPacket(
      FloorPacket(
        header = CommonHeader(PacketFlags.SECURE, shortId, roomId, keyEpoch, sessionId),
        action = floor.getValue("action").jsonPrimitive.int,
        priority = floor.getValue("priority").jsonPrimitive.int,
        floorSeq = floor.getValue("floorSeq").jsonPrimitive.int,
        seq = floor.getValue("seq").jsonPrimitive.long
      ),
      roomKey
    )
    assertEquals(ProtocolConstants.SECURE_FLOOR_PACKET_SIZE, sealedFloor.size)
    assertEquals(floor.getValue("wireHex").jsonPrimitive.content, ProtocolHelpers.bytesToHex(sealedFloor))

    val keyring = RoomKeyring().apply { setKey(roomId, keyEpoch, roomKey) }
    val openedVoice = PacketCrypto.openPacket(sealedVoice, keyring)
    assertTrue(openedVoice is OpenPacketResult.Ok)
    assertArrayEquals(voicePlain, ((openedVoice as OpenPacketResult.Ok).packet as VoicePacket).payload)

    val openedFloor = PacketCrypto.openPacket(sealedFloor, keyring)
    assertTrue(openedFloor is OpenPacketResult.Ok)
    val fp = (openedFloor as OpenPacketResult.Ok).packet as FloorPacket
    assertEquals(floor.getValue("action").jsonPrimitive.int, fp.action)
    assertEquals(floor.getValue("priority").jsonPrimitive.int, fp.priority)
    assertEquals(floor.getValue("floorSeq").jsonPrimitive.int, fp.floorSeq)
    assertEquals(floor.getValue("seq").jsonPrimitive.long, fp.seq)
  }

  @Test
  fun envelopeRandomJsonAll300SealedAnd100NegativeCasesPass() {
    val root = Json.parseToJsonElement(loadResourceText("/envelope_random.json")).jsonObject
    val sealedArr = root.getValue("sealed").jsonArray
    val negativeArr = root.getValue("negative").jsonArray
    assertEquals(300, sealedArr.size)
    assertEquals(100, negativeArr.size)

    for (elem in sealedArr) {
      val c = elem.jsonObject
      val id = c.getValue("id").jsonPrimitive.int
      val typeStr = c.getValue("type").jsonPrimitive.content
      val roomKey = ProtocolHelpers.hexToBytes(c.getValue("roomKeyHex").jsonPrimitive.content)
      val roomId = c.getValue("roomId").jsonPrimitive.long
      val keyEpoch = c.getValue("keyEpoch").jsonPrimitive.int
      val shortId = ProtocolHelpers.hexToBytes(c.getValue("senderShortIdHex").jsonPrimitive.content)
      val sessionId = c.getValue("sessionId").jsonPrimitive.long
      val seq = c.getValue("seq").jsonPrimitive.long
      val pktType = if (typeStr == "VOICE") PacketType.VOICE else PacketType.FLOOR

      val subkey = PacketCrypto.derivePacketSubkey(roomKey, pktType, roomId, keyEpoch, shortId, sessionId)
      assertEquals("subkey id=$id", c.getValue("subkeyHex").jsonPrimitive.content, ProtocolHelpers.bytesToHex(subkey))
      assertEquals("nonce id=$id", c.getValue("nonceHex").jsonPrimitive.content, ProtocolHelpers.bytesToHex(PacketCrypto.buildPacketNonce(seq)))

      val wire = if (typeStr == "VOICE") {
        PacketCrypto.sealPacket(
          VoicePacket(
            header = CommonHeader(PacketFlags.SECURE, shortId, roomId, keyEpoch, sessionId),
            seq = seq,
            timestamp = c.getValue("timestamp").jsonPrimitive.long,
            codec = c.getValue("codec").jsonPrimitive.int,
            payload = ProtocolHelpers.hexToBytes(c.getValue("plaintextHex").jsonPrimitive.content)
          ),
          roomKey
        )
      } else {
        PacketCrypto.sealPacket(
          FloorPacket(
            header = CommonHeader(PacketFlags.SECURE, shortId, roomId, keyEpoch, sessionId),
            action = c.getValue("action").jsonPrimitive.int,
            priority = c.getValue("priority").jsonPrimitive.int,
            floorSeq = c.getValue("floorSeq").jsonPrimitive.int,
            seq = seq
          ),
          roomKey
        )
      }
      assertEquals("wire id=$id", c.getValue("wireHex").jsonPrimitive.content, ProtocolHelpers.bytesToHex(wire))

      val keyring = RoomKeyring().apply { setKey(roomId, keyEpoch, roomKey) }
      val opened = PacketCrypto.openPacket(wire, keyring)
      assertTrue("open id=$id got $opened", opened is OpenPacketResult.Ok)
      val ok = opened as OpenPacketResult.Ok
      assertTrue(ok.secure)
      if (typeStr == "VOICE") {
        assertEquals(c.getValue("plaintextHex").jsonPrimitive.content, ProtocolHelpers.bytesToHex((ok.packet as VoicePacket).payload))
      } else {
        val fp = ok.packet as FloorPacket
        assertEquals(c.getValue("action").jsonPrimitive.int, fp.action)
        assertEquals(c.getValue("priority").jsonPrimitive.int, fp.priority)
        assertEquals(c.getValue("floorSeq").jsonPrimitive.int, fp.floorSeq)
      }
    }

    for (elem in negativeArr) {
      val c = elem.jsonObject
      val id = c.getValue("id").jsonPrimitive.int
      val keyring = RoomKeyring().apply {
        setKey(
          c.getValue("roomId").jsonPrimitive.long,
          c.getValue("keyEpoch").jsonPrimitive.int,
          ProtocolHelpers.hexToBytes(c.getValue("roomKeyHex").jsonPrimitive.content)
        )
      }
      val expect = OpenPacketErrorReason.valueOf(c.getValue("expectReason").jsonPrimitive.content)
      val res = PacketCrypto.openPacket(ProtocolHelpers.hexToBytes(c.getValue("wireHex").jsonPrimitive.content), keyring)
      assertEquals("negative id=$id", OpenPacketResult.Err(expect), res)
    }
  }

  @Test
  fun replayWindowCoversDuplicatesReorderTooOldSlideWraparoundAndForgedHighSeq() {
    val w = ReplayWindow()
    assertNull(w.getMaxSeq())

    // Initial accept
    assertEquals(ReplayCheckResult.Ok, w.accept(100L))
    assertEquals(100L, w.getMaxSeq())
    // Duplicate max
    assertEquals(ReplayCheckResult.Reject(ReplayRejectReason.REPLAY_DUPLICATE), w.accept(100L))

    // Reorder inside 64-entry window (age 1..63)
    assertEquals(ReplayCheckResult.Ok, w.accept(99L))
    assertEquals(ReplayCheckResult.Reject(ReplayRejectReason.REPLAY_DUPLICATE), w.accept(99L))
    assertEquals(ReplayCheckResult.Ok, w.accept(37L)) // age 63
    assertEquals(ReplayCheckResult.Reject(ReplayRejectReason.REPLAY_DUPLICATE), w.accept(37L))
    // Age 64 -> too old
    assertEquals(ReplayCheckResult.Reject(ReplayRejectReason.REPLAY_TOO_OLD), w.accept(36L))

    // Slide by 10 -> 110; 47 is age 63 (ok), 46 is age 64 (too old), 100 is age 10 (duplicate)
    assertEquals(ReplayCheckResult.Ok, w.accept(110L))
    assertEquals(ReplayCheckResult.Reject(ReplayRejectReason.REPLAY_DUPLICATE), w.accept(100L))
    assertEquals(ReplayCheckResult.Ok, w.accept(47L))
    assertEquals(ReplayCheckResult.Reject(ReplayRejectReason.REPLAY_TOO_OLD), w.accept(46L))

    // Large jump >= 64 resets mask
    assertEquals(ReplayCheckResult.Ok, w.accept(500L))
    assertEquals(ReplayCheckResult.Reject(ReplayRejectReason.REPLAY_TOO_OLD), w.accept(436L))
    assertEquals(ReplayCheckResult.Ok, w.accept(437L))

    // Wraparound across 0xFFFFFFFF -> 0 -> 1
    val wrapWin = ReplayWindow()
    assertEquals(ReplayCheckResult.Ok, wrapWin.accept(0xFFFFFFFEL))
    assertEquals(ReplayCheckResult.Ok, wrapWin.accept(0xFFFFFFFFL))
    assertEquals(ReplayCheckResult.Ok, wrapWin.accept(0L))
    assertEquals(ReplayCheckResult.Ok, wrapWin.accept(5L))
    assertEquals(ReplayCheckResult.Reject(ReplayRejectReason.REPLAY_DUPLICATE), wrapWin.accept(0xFFFFFFFFL))
    assertEquals(ReplayCheckResult.Ok, wrapWin.accept(0xFFFFFFFDL)) // age 8 across wrap
    assertEquals(ReplayCheckResult.Reject(ReplayRejectReason.REPLAY_TOO_OLD), wrapWin.accept(0xFFFFFFC5L)) // age 64

    // Critical security invariant: forged packet with high seq MUST NOT advance replay window
    val roomKey = ByteArray(32) { (0x10 + it).toByte() }
    val shortId = ProtocolHelpers.hexToBytes("8001020304050607")
    val keyring = RoomKeyring().apply { setKey(1L, 0, roomKey) }
    val replayTable = ReplayWindowTable()
    val opts = OpenPacketOptions(replayTable = replayTable)

    val valid1 = PacketCrypto.sealPacket(
      FloorPacket(CommonHeader(PacketFlags.SECURE, shortId, 1L, 0, 77L), FloorAction.START, FloorPriority.NORMAL, 1, 10L),
      roomKey
    )
    assertTrue(PacketCrypto.openPacket(valid1, keyring, opts) is OpenPacketResult.Ok)
    assertEquals(10L, replayTable.get(shortId, 77L, PacketType.FLOOR)?.getMaxSeq())

    val forgedHigh = PacketCrypto.sealPacket(
      FloorPacket(CommonHeader(PacketFlags.SECURE, shortId, 1L, 0, 77L), FloorAction.START, FloorPriority.NORMAL, 1, 9999L),
      roomKey
    )
    forgedHigh[forgedHigh.lastIndex] = (forgedHigh[forgedHigh.lastIndex].toInt() xor 0xFF).toByte()
    assertEquals(OpenPacketResult.Err(OpenPacketErrorReason.AUTH_FAILED), PacketCrypto.openPacket(forgedHigh, keyring, opts))
    // Window maxSeq MUST remain 10L!
    assertEquals(10L, replayTable.get(shortId, 77L, PacketType.FLOOR)?.getMaxSeq())
    val valid11 = PacketCrypto.sealPacket(
      FloorPacket(CommonHeader(PacketFlags.SECURE, shortId, 1L, 0, 77L), FloorAction.HEARTBEAT, FloorPriority.NORMAL, 1, 11L),
      roomKey
    )
    assertTrue(PacketCrypto.openPacket(valid11, keyring, opts) is OpenPacketResult.Ok)
  }

  @Test
  fun keyringEpochRolloverEvictionAndZeroization() {
    val keyring = RoomKeyring()
    val cache = SubkeyCache()
    val evicted = mutableListOf<Pair<Long, Int>>()
    keyring.onEvict { rId, epoch ->
      evicted.add(rId to epoch)
      cache.evictRoomEpoch(rId, epoch)
    }

    val k254 = ByteArray(32) { 1 }
    val k255 = ByteArray(32) { 2 }
    val k0 = ByteArray(32) { 3 }
    val k1 = ByteArray(32) { 4 }

    keyring.setKey(10L, 254, k254)
    keyring.setKey(10L, 255, k255)
    assertEquals(listOf(255, 254), keyring.listEpochs(10L))

    // Rollover 255 -> 0 evicts 254
    keyring.setKey(10L, 0, k0)
    assertEquals(listOf(0, 255), keyring.listEpochs(10L))
    assertNull(keyring.getKey(10L, 254))
    assertArrayEquals(k255, keyring.getKey(10L, 255))
    assertArrayEquals(k0, keyring.getKey(10L, 0))
    assertEquals(listOf(10L to 254), evicted)

    // Rollover 0 -> 1 evicts 255
    keyring.setKey(10L, 1, k1)
    assertEquals(listOf(1, 0), keyring.listEpochs(10L))
    assertEquals(listOf(10L to 254, 10L to 255), evicted)

    assertTrue(keyring.removeKey(10L, 0))
    assertEquals(listOf(1), keyring.listEpochs(10L))
    assertTrue(keyring.removeRoom(10L))
    assertTrue(keyring.listEpochs(10L).isEmpty())
  }

  @Test
  fun plaintextRejectedByDefaultVoiceMax1152AndSessionRotationThreshold() {
    val roomKey = ByteArray(32) { (it + 1).toByte() }
    val shortId = ProtocolHelpers.hexToBytes("0102030405060708")
    val keyring = RoomKeyring().apply { setKey(1L, 0, roomKey) }

    // Plaintext packet dropped by default
    val plainWire = ProtocolCodec.encode(
      FloorPacket(CommonHeader(PacketFlags.NONE, shortId, 1L, 0, 1L), FloorAction.START, FloorPriority.NORMAL, 1, 1L)
    )
    assertEquals(OpenPacketResult.Err(OpenPacketErrorReason.PLAINTEXT_REJECTED), PacketCrypto.openPacket(plainWire, keyring))
    assertTrue(PacketCrypto.openPacket(plainWire, keyring, OpenPacketOptions(allowPlaintext = true)) is OpenPacketResult.Ok)

    // Reserved flag bits rejected
    val badFlags = plainWire.copyOf()
    badFlags[3] = 0x03.toByte()
    assertEquals(OpenPacketResult.Err(OpenPacketErrorReason.INVALID_FLAGS), PacketCrypto.openPacket(badFlags, keyring))

    // VOICE max 1152 accepted, 1153 rejected
    val ok1152 = PacketCrypto.sealPacket(
      VoicePacket(CommonHeader(PacketFlags.SECURE, shortId, 1L, 0, 1L), 1L, 320L, AudioCodec.OPUS_16KHZ_MONO_20MS, ByteArray(1152) { 0x5A }),
      roomKey
    )
    assertEquals(ProtocolConstants.MAX_UDP_PAYLOAD_BYTES, ok1152.size)
    assertTrue(PacketCrypto.openPacket(ok1152, keyring) is OpenPacketResult.Ok)

    var threwOn1153 = false
    try {
      PacketCrypto.sealPacket(
        VoicePacket(CommonHeader(PacketFlags.SECURE, shortId, 1L, 0, 1L), 2L, 640L, AudioCodec.OPUS_16KHZ_MONO_20MS, ByteArray(1153)),
        roomKey
      )
    } catch (_: IllegalArgumentException) {
      threwOn1153 = true
    }
    assertTrue("Expected VOICE 1153-byte payload to be rejected", threwOn1153)

    // Rotation threshold
    assertFalse(PacketCrypto.needsSessionRotation(0xFFFFFFEFL))
    assertTrue(PacketCrypto.needsSessionRotation(0xFFFFFFF0L))
    assertTrue(PacketCrypto.needsSessionRotation(0xFFFFFFFFL))
  }

  @Test
  fun subkeyNonceUniquenessOver10000RandomTuples() {
    var state = 0x1234_5678_9ABC_DEF1L
    fun nextLong(): Long {
      state += -0x61c8864680b583ebL
      var z = state
      z = (z xor (z ushr 30)) * -0x40a7b892e31b1a47L
      z = (z xor (z ushr 27)) * -0x6b2fb644ecceee15L
      return z xor (z ushr 31)
    }

    val roomKey = ByteArray(32) { (it * 5 + 3).toByte() }
    val seen = HashSet<String>(16_384)
    val shortId = ByteArray(8)

    for (i in 0 until 10_000) {
      val type = if ((i and 1) == 0) PacketType.VOICE else PacketType.FLOOR
      val roomId = nextLong() and 0xFFFFFFFFL
      val epoch = (nextLong() and 0xFFL).toInt()
      var sid = nextLong()
      for (b in 0 until 8) {
        shortId[b] = (sid and 0xFFL).toByte()
        sid = sid ushr 8
      }
      val sessionId = nextLong() and 0xFFFFFFFFL
      val seq = nextLong() and 0xFFFFFFFFL

      val subkey = PacketCrypto.derivePacketSubkey(roomKey, type, roomId, epoch, shortId, sessionId)
      val nonce = PacketCrypto.buildPacketNonce(seq)
      val pair = "${ProtocolHelpers.bytesToHex(subkey)}:${ProtocolHelpers.bytesToHex(nonce)}"
      assertTrue("Duplicate (subkey, nonce) at iteration $i", seen.add(pair))
    }
    assertEquals(10_000, seen.size)
  }

  @Test
  fun threadStressFourThreadsFiveThousandSealOpenOnSharedKeyringAndCache() {
    val roomKey = ByteArray(32) { (0xA0 + it).toByte() }
    val keyring = RoomKeyring().apply { setKey(42L, 3, roomKey) }
    val cache = SubkeyCache(maxEntries = 512)
    val replayTable = ReplayWindowTable(maxEntries = 1024)
    val opts = OpenPacketOptions(replayTable = replayTable, subkeyCache = cache)

    val pool = Executors.newFixedThreadPool(4)
    val tasks = (0 until 4).map { tIdx ->
      Callable {
        val shortId = byteArrayOf(0x80.toByte(), 0, 0, 0, 0, 0, 0, tIdx.toByte())
        val sessionId = (1000 + tIdx).toLong()
        val payload = ByteArray(60) { ((it + tIdx) and 0xFF).toByte() }
        for (i in 1..5_000) {
          val pkt = VoicePacket(
            header = CommonHeader(PacketFlags.SECURE, shortId, 42L, 3, sessionId),
            seq = i.toLong(),
            timestamp = (i * 320).toLong(),
            codec = AudioCodec.OPUS_16KHZ_MONO_20MS,
            payload = payload
          )
          val wire = PacketCrypto.sealPacket(pkt, roomKey, cache)
          val opened = PacketCrypto.openPacket(wire, keyring, opts)
          assertTrue("Thread $tIdx seq $i failed: $opened", opened is OpenPacketResult.Ok)
          val v = (opened as OpenPacketResult.Ok).packet as VoicePacket
          assertArrayEquals(payload, v.payload)
        }
        5_000
      }
    }

    val total = pool.invokeAll(tasks).sumOf { it.get() }
    pool.shutdownNow()
    assertEquals(20_000, total)
  }

  @Test
  fun fuzz10000RandomByteArraysIntoOpenPacketNeverThrows() {
    var state = 0x5754_4352_5950_5401L
    fun nextLong(): Long {
      state += -0x61c8864680b583ebL
      var z = state
      z = (z xor (z ushr 30)) * -0x40a7b892e31b1a47L
      z = (z xor (z ushr 27)) * -0x6b2fb644ecceee15L
      return z xor (z ushr 31)
    }

    val roomKey = ByteArray(32) { it.toByte() }
    val keyring = RoomKeyring().apply { setKey(1L, 0, roomKey) }
    val opts = OpenPacketOptions(replayTable = ReplayWindowTable(), subkeyCache = SubkeyCache())

    var errCount = 0
    for (i in 0 until 10_000) {
      val len = ((nextLong() ushr 1) % 1300L).toInt()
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
      if ((i and 3) == 0 && len >= 21) {
        buf[0] = ProtocolConstants.PROTOCOL_MAGIC.toByte()
        buf[1] = ProtocolConstants.PROTOCOL_VERSION.toByte()
        buf[2] = if ((i and 4) == 0) PacketType.VOICE.toByte() else PacketType.FLOOR.toByte()
        buf[3] = PacketFlags.SECURE.toByte()
        buf[12] = 0; buf[13] = 0; buf[14] = 0; buf[15] = 1
        buf[16] = 0
      }
      val res = PacketCrypto.openPacket(buf, keyring, opts)
      if (res is OpenPacketResult.Err) {
        errCount += 1
      }
    }
    assertTrue("Expected malformed/unauthenticated fuzz inputs to fail", errCount > 9_900)
  }
}
