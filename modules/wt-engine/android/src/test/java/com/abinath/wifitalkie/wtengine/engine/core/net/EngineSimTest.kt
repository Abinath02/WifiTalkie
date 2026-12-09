package com.abinath.wifitalkie.wtengine.engine.core.net

import com.abinath.wifitalkie.wtengine.engine.core.crypto.OpenPacketErrorReason
import com.abinath.wifitalkie.wtengine.engine.core.crypto.PacketCrypto
import com.abinath.wifitalkie.wtengine.engine.core.floor.FloorStatus
import com.abinath.wifitalkie.wtengine.engine.core.protocol.AudioCodec
import com.abinath.wifitalkie.wtengine.engine.core.protocol.CommonHeader
import com.abinath.wifitalkie.wtengine.engine.core.protocol.DecodeResult
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorAction
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorPacket
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorPriority
import com.abinath.wifitalkie.wtengine.engine.core.protocol.PacketFlags
import com.abinath.wifitalkie.wtengine.engine.core.protocol.PacketType
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolCodec
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolHelpers
import com.abinath.wifitalkie.wtengine.engine.core.protocol.VoicePacket
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class EngineSimTest {
  companion object {
    const val SEEDS: Int = 200
    const val ROOM_ID: Long = 100L
  }

  private fun peerId(firstByte: Int, tag: Int): ByteArray =
    ByteArray(32) { i -> if (i == 0) firstByte.toByte() else ((tag * 17 + i) and 0xFF).toByte() }

  private fun teamId(seed: Int): ByteArray = ByteArray(32) { ((seed * 31 + it) and 0xFF).toByte() }
  private fun roomKey(seed: Int): ByteArray = ByteArray(32) { ((seed * 13 + it + 7) and 0xFF).toByte() }

  private fun setupThreeNodes(
    seed: Int,
    lossRate: Double = 0.0,
    dupRate: Double = 0.0,
    minDelayMs: Long = 1L,
    maxDelayMs: Long = 8L,
    maxConsecutiveDropsSamePacket: Int? = null,
    failDestIp: String? = null,
    giveKeyToC: Boolean = true,
    packetDropPredicate: ((String, String, ByteArray) -> Boolean)? = null
  ): Triple<SimNetwork, Triple<SimNetwork.SimNode, SimNetwork.SimNode, SimNetwork.SimNode>, ByteArray> {
    val tId = teamId(seed)
    val rKey = roomKey(seed)
    val net = SimNetwork(
      seed = seed.toLong() * 0x9E3779B9L + 1L,
      lossRate = lossRate,
      dupRate = dupRate,
      minDelayMs = minDelayMs,
      maxDelayMs = maxDelayMs,
      maxConsecutiveDropsSamePacket = maxConsecutiveDropsSamePacket,
      failDestIp = failDestIp,
      packetDropPredicate = packetDropPredicate
    )
    // A has 0x7F..., B has 0x80..., C has 0x90... (tests unsigned tie-break too)
    val a = net.addNode("A", "10.0.0.1", peerId = peerId(0x7F, seed + 1), teamId = tId)
    val b = net.addNode("B", "10.0.0.2", peerId = peerId(0x80, seed + 2), teamId = tId)
    val c = net.addNode("C", "10.0.0.3", peerId = peerId(0x90, seed + 3), teamId = tId)
    net.discoverAll(tId)
    a.core.setRoomKey(ROOM_ID, 0, rKey)
    b.core.setRoomKey(ROOM_ID, 0, rKey)
    if (giveKeyToC) {
      c.core.setRoomKey(ROOM_ID, 0, rKey)
    }
    return Triple(net, Triple(a, b, c), rKey)
  }

  @Test
  fun scenario1PttVoiceDeliveryInOrderAndReleaseOver200Seeds() {
    for (seed in 1..SEEDS) {
      val (net, nodes, _) = setupThreeNodes(
        seed = seed,
        lossRate = 0.0,
        dupRate = 0.25,
        minDelayMs = 1L,
        maxDelayMs = 8L
      )
      val (a, b, c) = nodes

      a.core.pttDown(ROOM_ID, nowMs = net.nowMs)
      net.advanceTo(net.nowMs + 20L)

      val expectedPayloads = (0 until 5).map { idx ->
        ByteArray(60) { i -> ((seed + idx * 19 + i) and 0xFF).toByte() }
      }
      for (payload in expectedPayloads) {
        assertTrue(a.core.sendVoiceFrame(ROOM_ID, payload, net.nowMs))
        net.advanceTo(net.nowMs + 20L)
      }
      net.drain(50L)

      assertEquals("seed=$seed B receiving", FloorStatus.RECEIVING, b.core.getRoomFloorState(ROOM_ID)?.status)
      assertEquals("seed=$seed C receiving", FloorStatus.RECEIVING, c.core.getRoomFloorState(ROOM_ID)?.status)
      assertArrayEquals(a.shortId, b.core.getRoomFloorState(ROOM_ID)?.holder?.shortId)
      assertArrayEquals(a.shortId, c.core.getRoomFloorState(ROOM_ID)?.holder?.shortId)

      val bVoice = b.events.filterIsInstance<EngineSinkEvent.VoicePayload>()
      val cVoice = c.events.filterIsInstance<EngineSinkEvent.VoicePayload>()
      assertEquals("seed=$seed B count", expectedPayloads.size, bVoice.size)
      assertEquals("seed=$seed C count", expectedPayloads.size, cVoice.size)
      for (i in expectedPayloads.indices) {
        assertArrayEquals("seed=$seed B payload $i", expectedPayloads[i], bVoice[i].bytes)
        assertArrayEquals("seed=$seed C payload $i", expectedPayloads[i], cVoice[i].bytes)
      }

      a.core.pttUp(ROOM_ID, net.nowMs)
      net.drain(50L)
      assertEquals("seed=$seed A idle", FloorStatus.IDLE, a.core.getRoomFloorState(ROOM_ID)?.status)
      assertEquals("seed=$seed B idle", FloorStatus.IDLE, b.core.getRoomFloorState(ROOM_ID)?.status)
      assertEquals("seed=$seed C idle", FloorStatus.IDLE, c.core.getRoomFloorState(ROOM_ID)?.status)
      net.assertAllSubkeyNoncesDistinct()
    }
  }

  @Test
  fun scenario2ContentionWithin200msWith20PercentLossConvergesInBothOrdersOver200Seeds() {
    var totalTx = 0
    var totalDropped = 0

    for (seed in 1..SEEDS) {
      for (aFirst in listOf(true, false)) {
        val (net, nodes, _) = setupThreeNodes(
          seed = seed * 2 + (if (aFirst) 0 else 1),
          lossRate = 0.20,
          dupRate = 0.10,
          minDelayMs = 20L,
          maxDelayMs = 45L,
          // Cap consecutive drops of the same repeat=3 burst at 2 so 20% random loss does not become a 100% partition
          maxConsecutiveDropsSamePacket = 2
        )
        val (a, b, c) = nodes
        val gapMs = net.prng.nextLong(1L, 15L)

        if (aFirst) {
          a.core.pttDown(ROOM_ID, nowMs = net.nowMs)
          net.advanceTo(net.nowMs + gapMs)
          b.core.pttDown(ROOM_ID, nowMs = net.nowMs)
        } else {
          b.core.pttDown(ROOM_ID, nowMs = net.nowMs)
          net.advanceTo(net.nowMs + gapMs)
          a.core.pttDown(ROOM_ID, nowMs = net.nowMs)
        }

        net.drain(150L)

        // A has shortId starting 0x7F, B starts 0x80 -> A MUST win in both orders (unsigned 0x7F < 0x80)
        assertEquals("seed=$seed aFirst=$aFirst A TALKING", FloorStatus.TALKING, a.core.getRoomFloorState(ROOM_ID)?.status)
        assertEquals("seed=$seed aFirst=$aFirst B RECEIVING", FloorStatus.RECEIVING, b.core.getRoomFloorState(ROOM_ID)?.status)
        assertEquals("seed=$seed aFirst=$aFirst C RECEIVING", FloorStatus.RECEIVING, c.core.getRoomFloorState(ROOM_ID)?.status)
        assertArrayEquals(a.shortId, b.core.getRoomFloorState(ROOM_ID)?.holder?.shortId)
        assertArrayEquals(a.shortId, c.core.getRoomFloorState(ROOM_ID)?.holder?.shortId)

        // Because gapMs (1..15) < minDelayMs (20), both A and B entered TALKING -> loser B MUST get FloorLost(A)
        val bGotFloorLost = b.events.any { it is EngineSinkEvent.FloorLost && it.winnerShortId.contentEquals(a.shortId) }
        assertTrue("seed=$seed aFirst=$aFirst loser B MUST have received FloorLost(A)", bGotFloorLost)

        totalTx += net.totalTxAttempts
        totalDropped += net.totalDroppedByLoss
        net.assertAllSubkeyNoncesDistinct()
      }
    }

    val observedLoss = totalDropped.toDouble() / totalTx.toDouble()
    assertTrue("Expected ~20% observed loss, got $observedLoss", observedLoss in 0.14..0.26)
  }

  @Test
  fun scenario3StopLost100PercentWatchdogReleasesAt1500msOver200Seeds() {
    for (seed in 1..SEEDS) {
      val (net, nodes, _) = setupThreeNodes(
        seed = seed + 1000,
        lossRate = 0.0,
        minDelayMs = 1L,
        maxDelayMs = 10L,
        packetDropPredicate = { _, _, bytes ->
          val dec = ProtocolCodec.decode(bytes)
          dec is DecodeResult.Ok && dec.packet is FloorPacket && dec.packet.action == FloorAction.STOP
        }
      )
      val (a, b, c) = nodes

      a.core.pttDown(ROOM_ID, nowMs = net.nowMs)
      net.advanceTo(net.nowMs + 40L)
      assertTrue(a.core.sendVoiceFrame(ROOM_ID, ByteArray(40) { 0x11 }, net.nowMs))
      net.advanceTo(net.nowMs + 30L)
      assertEquals(FloorStatus.RECEIVING, b.core.getRoomFloorState(ROOM_ID)?.status)
      assertEquals(FloorStatus.RECEIVING, c.core.getRoomFloorState(ROOM_ID)?.status)

      // A releases PTT, but 100% of STOP packets are dropped
      a.core.pttUp(ROOM_ID, net.nowMs)
      net.advanceTo(net.nowMs + 500L)
      assertEquals(FloorStatus.IDLE, a.core.getRoomFloorState(ROOM_ID)?.status)
      // Still receiving before 1500ms watchdog
      assertEquals(FloorStatus.RECEIVING, b.core.getRoomFloorState(ROOM_ID)?.status)
      assertEquals(FloorStatus.RECEIVING, c.core.getRoomFloorState(ROOM_ID)?.status)

      // Advance past 1500 ms watchdog -> both B and C release to IDLE via onTick
      net.advanceTo(net.nowMs + 1_150L)
      assertEquals("seed=$seed B watchdog idle", FloorStatus.IDLE, b.core.getRoomFloorState(ROOM_ID)?.status)
      assertEquals("seed=$seed C watchdog idle", FloorStatus.IDLE, c.core.getRoomFloorState(ROOM_ID)?.status)
      assertTrue(b.events.any { it is EngineSinkEvent.StopPlayback })
      assertTrue(c.events.any { it is EngineSinkEvent.StopPlayback })
      net.assertAllSubkeyNoncesDistinct()
    }
  }

  @Test
  fun scenario4LateJoinerAdoptsOnFirstVoiceAfterReceivingKeyOver200Seeds() {
    for (seed in 1..SEEDS) {
      val (net, nodes, rKey) = setupThreeNodes(
        seed = seed + 2000,
        giveKeyToC = false
      )
      val (a, _, c) = nodes

      // A starts talking and sends a voice frame before C has the room key
      a.core.pttDown(ROOM_ID, nowMs = net.nowMs)
      net.advanceTo(net.nowMs + 20L)
      assertTrue(a.core.sendVoiceFrame(ROOM_ID, byteArrayOf(1, 2, 3), net.nowMs))
      net.drain(20L)

      assertNull(c.core.getRoomFloorState(ROOM_ID))
      assertTrue((c.core.getStatsSnapshot().rxDropped[OpenPacketErrorReason.UNKNOWN_KEY.name] ?: 0L) >= 1L)

      // Now C receives the room key and A sends the next VOICE frame
      c.core.setRoomKey(ROOM_ID, 0, rKey)
      val latePayload = ByteArray(48) { ((seed + it) and 0xFF).toByte() }
      assertTrue(a.core.sendVoiceFrame(ROOM_ID, latePayload, net.nowMs))
      net.drain(20L)

      assertEquals("seed=$seed C adopted", FloorStatus.RECEIVING, c.core.getRoomFloorState(ROOM_ID)?.status)
      assertArrayEquals(a.shortId, c.core.getRoomFloorState(ROOM_ID)?.holder?.shortId)
      val cPayloads = c.events.filterIsInstance<EngineSinkEvent.VoicePayload>()
      assertEquals(1, cPayloads.size)
      assertArrayEquals(latePayload, cPayloads[0].bytes)
      net.assertAllSubkeyNoncesDistinct()
    }
  }

  @Test
  fun scenario5DropReasonsUnknownEpochRemovedKeyPlaintextBadTagReplayOver200Seeds() {
    for (seed in 1..SEEDS) {
      val (net, nodes, rKey) = setupThreeNodes(seed = seed + 3000)
      val (a, b, _) = nodes

      // 1. Unknown epoch (epoch 5 when only epoch 0 installed)
      val wrongEpoch = PacketCrypto.sealPacket(
        FloorPacket(CommonHeader(PacketFlags.SECURE, a.shortId, ROOM_ID, 5, 10L), FloorAction.START, FloorPriority.NORMAL, 1, 1L),
        rKey
      )
      b.core.onDatagram(a.ip, a.udpPort, wrongEpoch, net.nowMs)
      assertEquals(1L, b.core.getStatsSnapshot().rxDropped[OpenPacketErrorReason.UNKNOWN_KEY.name])

      // 2. Plaintext datagram
      val plain = ProtocolCodec.encode(
        FloorPacket(CommonHeader(PacketFlags.NONE, a.shortId, ROOM_ID, 0, 10L), FloorAction.START, FloorPriority.NORMAL, 1, 2L)
      )
      b.core.onDatagram(a.ip, a.udpPort, plain, net.nowMs)
      assertEquals(1L, b.core.getStatsSnapshot().rxDropped[OpenPacketErrorReason.PLAINTEXT_REJECTED.name])

      // 3. Bad GCM tag
      val valid = PacketCrypto.sealPacket(
        FloorPacket(CommonHeader(PacketFlags.SECURE, a.shortId, ROOM_ID, 0, 10L), FloorAction.START, FloorPriority.NORMAL, 1, 3L),
        rKey
      )
      val badTag = valid.copyOf().apply { this[lastIndex] = (this[lastIndex].toInt() xor 0xFF).toByte() }
      b.core.onDatagram(a.ip, a.udpPort, badTag, net.nowMs)
      assertEquals(1L, b.core.getStatsSnapshot().rxDropped[OpenPacketErrorReason.AUTH_FAILED.name])

      // 4. Valid packet accepted once, replay rejected as REPLAY_DUPLICATE
      b.core.onDatagram(a.ip, a.udpPort, valid, net.nowMs)
      assertEquals(1L, b.core.getStatsSnapshot().rxOk)
      b.core.onDatagram(a.ip, a.udpPort, valid, net.nowMs)
      assertEquals(1L, b.core.getStatsSnapshot().rxDropped[OpenPacketErrorReason.REPLAY_DUPLICATE.name])

      // 5. Removed room key -> UNKNOWN_KEY
      assertTrue(b.core.removeRoomKey(ROOM_ID, 0))
      val afterRemove = PacketCrypto.sealPacket(
        FloorPacket(CommonHeader(PacketFlags.SECURE, a.shortId, ROOM_ID, 0, 10L), FloorAction.HEARTBEAT, FloorPriority.NORMAL, 1, 4L),
        rKey
      )
      b.core.onDatagram(a.ip, a.udpPort, afterRemove, net.nowMs)
      assertEquals(2L, b.core.getStatsSnapshot().rxDropped[OpenPacketErrorReason.UNKNOWN_KEY.name])
      net.assertAllSubkeyNoncesDistinct()
    }
  }

  @Test
  fun scenario6SessionRotationNearThresholdAcceptedAndOldReplaysRejectedOver200Seeds() {
    for (seed in 1..SEEDS) {
      val (net, nodes, _) = setupThreeNodes(seed = seed + 4000)
      val (a, b, c) = nodes

      val initialSessionId = a.core.currentSessionId()
      a.core.pttDown(ROOM_ID, nowMs = net.nowMs)
      net.drain(20L)

      // Force VOICE seq to 0xFFFFFFEF (one packet before rotation threshold 0xFFFFFFF0)
      a.core.setNextTxSeqForTest(ROOM_ID, PacketType.VOICE, 0xFFFFFFEFL)
      val preRotateCount = net.sentLog.size
      assertTrue(a.core.sendVoiceFrame(ROOM_ID, byteArrayOf(0x01, 0x02), net.nowMs))
      val oldSessionWire = net.sentLog[preRotateCount].bytes.copyOf()
      net.advanceTo(net.nowMs + 20L)
      assertEquals(initialSessionId, a.core.currentSessionId())
      assertEquals(0L, a.core.getStatsSnapshot().sessionRotations)

      // Next VOICE frame hits 0xFFFFFFF0 -> triggers session rotation!
      assertTrue(a.core.sendVoiceFrame(ROOM_ID, byteArrayOf(0x03, 0x04), net.nowMs))
      net.drain(30L)

      val rotatedSessionId = a.core.currentSessionId()
      assertNotEquals("seed=$seed sessionId must rotate", initialSessionId, rotatedSessionId)
      assertEquals(1L, a.core.getStatsSnapshot().sessionRotations)

      // Both B and C received both the pre-rotation and post-rotation payloads
      val bPayloads = b.events.filterIsInstance<EngineSinkEvent.VoicePayload>()
      val cPayloads = c.events.filterIsInstance<EngineSinkEvent.VoicePayload>()
      assertEquals(2, bPayloads.size)
      assertEquals(2, cPayloads.size)
      assertArrayEquals(byteArrayOf(0x03, 0x04), bPayloads[1].bytes)
      assertArrayEquals(byteArrayOf(0x03, 0x04), cPayloads[1].bytes)

      // Replaying old-session wire packet afterwards MUST be rejected by B and C as REPLAY_DUPLICATE
      val bDupBefore = b.core.getStatsSnapshot().rxDropped[OpenPacketErrorReason.REPLAY_DUPLICATE.name] ?: 0L
      val cDupBefore = c.core.getStatsSnapshot().rxDropped[OpenPacketErrorReason.REPLAY_DUPLICATE.name] ?: 0L
      b.core.onDatagram(a.ip, a.udpPort, oldSessionWire, net.nowMs)
      c.core.onDatagram(a.ip, a.udpPort, oldSessionWire, net.nowMs)
      assertEquals(bDupBefore + 1L, b.core.getStatsSnapshot().rxDropped[OpenPacketErrorReason.REPLAY_DUPLICATE.name])
      assertEquals(cDupBefore + 1L, c.core.getStatsSnapshot().rxDropped[OpenPacketErrorReason.REPLAY_DUPLICATE.name])

      net.assertAllSubkeyNoncesDistinct()
    }
  }

  @Test
  fun scenario7And8Repeat3SendsIdenticalBytesOnceSealedAndProcessedOnceOver200Seeds() {
    for (seed in 1..SEEDS) {
      val (net, nodes, _) = setupThreeNodes(seed = seed + 5000, lossRate = 0.0, dupRate = 0.0)
      val (a, b, c) = nodes

      a.core.pttDown(ROOM_ID, nowMs = net.nowMs)

      // 1 unique FLOOR packet sealed, sent repeat=3 to 2 peers = 6 UDP datagrams, ALL byte-identical
      assertEquals(1L, a.core.getStatsSnapshot().txFloorPackets)
      assertEquals(1, a.sealer.sealCount)
      assertEquals(6L, a.core.getStatsSnapshot().txDatagramsSent)
      assertEquals(6, net.sentLog.size)
      val firstWire = net.sentLog[0].bytes
      for (rec in net.sentLog) {
        assertArrayEquals("seed=$seed repeat bytes must be identical", firstWire, rec.bytes)
      }

      net.drain(50L)

      // Each receiver accepted 1 and dropped 2 as REPLAY_DUPLICATE
      assertEquals(1L, b.core.getStatsSnapshot().rxOk)
      assertEquals(2L, b.core.getStatsSnapshot().rxDropped[OpenPacketErrorReason.REPLAY_DUPLICATE.name])
      assertEquals(1L, c.core.getStatsSnapshot().rxOk)
      assertEquals(2L, c.core.getStatsSnapshot().rxDropped[OpenPacketErrorReason.REPLAY_DUPLICATE.name])
      assertEquals(1, b.events.count { it is EngineSinkEvent.StartPlayback })
      assertEquals(1, c.events.count { it is EngineSinkEvent.StartPlayback })
      net.assertAllSubkeyNoncesDistinct()
    }
  }

  @Test
  fun scenario9NextTickDelayNullWhenIdleAndAtMost50WhileActive() {
    val (net, nodes, _) = setupThreeNodes(seed = 6001)
    val (a, b, c) = nodes

    assertNull(a.core.nextTickDelayMs(net.nowMs))
    assertNull(b.core.nextTickDelayMs(net.nowMs))
    assertNull(c.core.nextTickDelayMs(net.nowMs))

    a.core.pttDown(ROOM_ID, nowMs = net.nowMs)
    val aDelay = a.core.nextTickDelayMs(net.nowMs)
    assertNotNull(aDelay)
    assertTrue("Expected <= 50ms while TALKING, got $aDelay", aDelay!! in 0L..50L)

    net.drain(50L)
    val bDelay = b.core.nextTickDelayMs(net.nowMs)
    val cDelay = c.core.nextTickDelayMs(net.nowMs)
    assertNotNull(bDelay)
    assertNotNull(cDelay)
    assertTrue(bDelay!! in 0L..50L)
    assertTrue(cDelay!! in 0L..50L)

    a.core.pttUp(ROOM_ID, net.nowMs)
    net.drain(50L)
    assertNull(a.core.nextTickDelayMs(net.nowMs))
    assertNull(b.core.nextTickDelayMs(net.nowMs))
    assertNull(c.core.nextTickDelayMs(net.nowMs))
    net.assertAllSubkeyNoncesDistinct()
  }

  @Test
  fun scenario10UdpOutFailureForOnePeerDoesNotStopDeliveryToOthersOver200Seeds() {
    for (seed in 1..SEEDS) {
      val (net, nodes, _) = setupThreeNodes(
        seed = seed + 7000,
        failDestIp = "10.0.0.2" // B's send fails every time
      )
      val (a, b, c) = nodes

      a.core.pttDown(ROOM_ID, nowMs = net.nowMs)
      net.advanceTo(net.nowMs + 20L)
      val payload = ByteArray(60) { ((seed + it) and 0xFF).toByte() }
      assertTrue(a.core.sendVoiceFrame(ROOM_ID, payload, net.nowMs))
      net.drain(50L)

      // B received nothing, C received everything, and A counted the 4 failed sends (3 START + 1 VOICE)
      assertEquals(FloorStatus.IDLE, b.core.getRoomFloorState(ROOM_ID)?.status)
      assertEquals(FloorStatus.RECEIVING, c.core.getRoomFloorState(ROOM_ID)?.status)
      assertEquals(1, c.events.filterIsInstance<EngineSinkEvent.VoicePayload>().size)
      assertArrayEquals(payload, c.events.filterIsInstance<EngineSinkEvent.VoicePayload>()[0].bytes)
      assertEquals(4L, a.core.getStatsSnapshot().txSendErrors)
      assertEquals(4L, a.core.getStatsSnapshot().txDatagramsSent)
      net.assertAllSubkeyNoncesDistinct()
    }
  }

  @Test
  fun scenario11TenThousandRandomDatagramsNeverThrowAndLeaveFloorStatesUnchanged() {
    val (net, nodes, _) = setupThreeNodes(seed = 8001)
    val (_, b, _) = nodes
    val prng = SeededPrng(0x5754_5349_4D5F_0011L)

    for (i in 0 until 10_000) {
      val len = prng.nextInt(1300)
      val bytes = ByteArray(len) { (prng.nextLong() and 0xFFL).toByte() }
      b.core.onDatagram("10.0.9.${i % 250}", 50000 + (i % 1000), bytes, net.nowMs)
    }

    assertEquals(FloorStatus.IDLE, b.core.getRoomFloorState(ROOM_ID)?.status)
    assertEquals(0L, b.core.getStatsSnapshot().rxOk)
    assertEquals(10_000L, b.core.getStatsSnapshot().rxDropped.values.sum())
  }

  @Test
  fun scenario12Flood5000DatagramsFromRandomShortIdsAndSessionIdsRespectsAllTableCaps() {
    val (net, nodes, rKey) = setupThreeNodes(seed = 9001)
    val (_, b, _) = nodes
    val prng = SeededPrng(0x5754_464C_4F4F_0012L)

    for (i in 0 until 5_000) {
      val sid = ByteArray(8) { (prng.nextLong() and 0xFFL).toByte() }
      val sessionId = prng.nextLong() and 0xFFFFFFFFL
      // Use valid sealed VOICE/FLOOR packets so both SubkeyCache AND ReplayWindowTable are exercised
      val pkt = if ((i and 1) == 0) {
        PacketCrypto.sealPacket(
          VoicePacket(
            header = CommonHeader(PacketFlags.SECURE, sid, ROOM_ID, 0, sessionId),
            seq = 1L,
            timestamp = 0L,
            codec = AudioCodec.OPUS_16KHZ_MONO_20MS,
            payload = byteArrayOf(1, 2, 3, 4)
          ),
          rKey
        )
      } else {
        PacketCrypto.sealPacket(
          FloorPacket(
            header = CommonHeader(PacketFlags.SECURE, sid, ROOM_ID, 0, sessionId),
            action = FloorAction.HEARTBEAT,
            priority = FloorPriority.NORMAL,
            floorSeq = 1,
            seq = 1L
          ),
          rKey
        )
      }
      b.core.onDatagram("10.1.${(i / 256) % 256}.${i % 256}", 50005, pkt, net.nowMs)
    }

    assertEquals(5_000L, b.core.getStatsSnapshot().rxOk)
    assertTrue("SubkeyCache exceeded cap 512: ${b.core.subkeyCacheSize()}", b.core.subkeyCacheSize() <= 512)
    assertTrue("ReplayWindowTable exceeded cap 1024: ${b.core.replayTableSize()}", b.core.replayTableSize() <= 1024)
    assertTrue("PeerTable exceeded cap 64: ${b.core.peerCount()}", b.core.peerCount() <= 64)
    assertEquals(512, b.core.subkeyCacheSize())
    assertEquals(1024, b.core.replayTableSize())
    assertEquals(2, b.core.peerCount()) // UDP flood must NOT insert into PeerTable!
  }
}
