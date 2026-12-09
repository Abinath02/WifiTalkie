package com.abinath.wifitalkie.wtengine.engine.core.net

import com.abinath.wifitalkie.wtengine.engine.core.crypto.OpenPacketErrorReason
import com.abinath.wifitalkie.wtengine.engine.core.crypto.PacketCrypto
import com.abinath.wifitalkie.wtengine.engine.core.floor.FloorStatus
import com.abinath.wifitalkie.wtengine.engine.core.protocol.AudioCodec
import com.abinath.wifitalkie.wtengine.engine.core.protocol.CommonHeader
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorAction
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorPacket
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorPriority
import com.abinath.wifitalkie.wtengine.engine.core.protocol.PacketFlags
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolCodec
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolHelpers
import com.abinath.wifitalkie.wtengine.engine.core.protocol.VoicePacket
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class EngineCoreTest {
  private fun seededRandom(seed: Long): EngineRandom {
    var state = seed
    return EngineRandom { n ->
      ByteArray(n) {
        state += -0x61c8864680b583ebL
        var z = state
        z = (z xor (z ushr 30)) * -0x40a7b892e31b1a47L
        z = (z xor (z ushr 27)) * -0x6b2fb644ecceee15L
        ((z xor (z ushr 31)) and 0xFFL).toByte()
      }
    }
  }

  @Test
  fun voicePayloadDeliveredOnlyWhenSenderIsActiveHolderAndAddressMismatchIsCounted() {
    var nowMs = 1000L
    val events = mutableListOf<EngineSinkEvent>()
    val teamId = ByteArray(32) { 0x11 }
    val roomKey = ByteArray(32) { 0x22 }
    val localPeerId = ByteArray(32) { 0x01 }
    val peerAPeerId = ByteArray(32) { 0x0A }
    val peerBPeerId = ByteArray(32) { 0x0B }
    val shortA = peerAPeerId.copyOfRange(0, 8)
    val shortB = peerBPeerId.copyOfRange(0, 8)

    val core = EngineCore(
      udpOut = { _, _, _ -> UdpSendResult.Ok },
      clock = { nowMs },
      random = seededRandom(1L),
      sink = { events.add(it) }
    )
    core.setLocalIdentity(localPeerId, localPeerId.copyOfRange(0, 8), FloorPriority.NORMAL, teamId)
    core.setRoomKey(1L, 0, roomKey)
    core.onPeerDiscovered(DiscoveryCodec.build(peerAPeerId, teamId, 50005, 50015), "10.0.0.10", nowMs)
    core.onPeerDiscovered(DiscoveryCodec.build(peerBPeerId, teamId, 50005, 50015), "10.0.0.11", nowMs)

    // Peer A takes floor via START from its discovered address
    val startA = PacketCrypto.sealPacket(
      FloorPacket(CommonHeader(PacketFlags.SECURE, shortA, 1L, 0, 100L), FloorAction.START, FloorPriority.NORMAL, 1, 1L),
      roomKey
    )
    core.onDatagram("10.0.0.10", 50005, startA, nowMs)
    assertEquals(FloorStatus.RECEIVING, core.getRoomFloorState(1L)?.status)
    assertEquals(0L, core.getStatsSnapshot().addressMismatches)

    // Peer B sends VOICE while A is holder -> MUST NOT be delivered to sink
    val voiceB = PacketCrypto.sealPacket(
      VoicePacket(CommonHeader(PacketFlags.SECURE, shortB, 1L, 0, 200L), 1L, 0L, AudioCodec.OPUS_16KHZ_MONO_20MS, byteArrayOf(9, 9, 9)),
      roomKey
    )
    core.onDatagram("10.0.0.11", 50005, voiceB, nowMs + 20L)
    assertTrue(events.none { it is EngineSinkEvent.VoicePayload })
    assertEquals(1L, core.getStatsSnapshot().rxDropped[EngineCore.DROP_VOICE_NOT_HOLDER])

    // Peer A sends VOICE from a DIFFERENT IP -> counted as address mismatch, PeerTable unchanged, voice still delivered
    val voiceA = PacketCrypto.sealPacket(
      VoicePacket(CommonHeader(PacketFlags.SECURE, shortA, 1L, 0, 100L), 1L, 320L, AudioCodec.OPUS_16KHZ_MONO_20MS, byteArrayOf(1, 2, 3, 4)),
      roomKey
    )
    core.onDatagram("10.0.0.250", 50005, voiceA, nowMs + 40L)
    val payloads = events.filterIsInstance<EngineSinkEvent.VoicePayload>()
    assertEquals(1, payloads.size)
    assertArrayEquals(byteArrayOf(1, 2, 3, 4), payloads[0].bytes)
    assertEquals(1L, core.getStatsSnapshot().addressMismatches)
    assertEquals("10.0.0.10", core.getPeersSnapshot().first { it.peerIdHex == ProtocolHelpers.bytesToHex(peerAPeerId) }.ip)
  }

  @Test
  fun plaintextRejectedAndTickDelayIsNullWhenIdleAndBoundedWhenActive() {
    var nowMs = 5000L
    val teamId = ByteArray(32) { 0x33 }
    val roomKey = ByteArray(32) { 0x44 }
    val localPeerId = ByteArray(32) { 0x05 }
    val remoteShort = ByteArray(8) { 0x06 }

    val core = EngineCore(
      udpOut = { _, _, _ -> UdpSendResult.Ok },
      clock = { nowMs },
      random = seededRandom(2L),
      sink = {}
    )
    core.setLocalIdentity(localPeerId, localPeerId.copyOfRange(0, 8), FloorPriority.NORMAL, teamId)
    core.setRoomKey(7L, 0, roomKey)

    // Idle -> nextTickDelayMs is null
    assertNull(core.nextTickDelayMs(nowMs))

    // Plaintext datagram dropped
    val plain = ProtocolCodec.encode(
      FloorPacket(CommonHeader(PacketFlags.NONE, remoteShort, 7L, 0, 1L), FloorAction.START, FloorPriority.NORMAL, 1, 1L)
    )
    core.onDatagram("10.0.0.2", 50005, plain, nowMs)
    assertEquals(1L, core.getStatsSnapshot().rxDropped[OpenPacketErrorReason.PLAINTEXT_REJECTED.name])
    assertEquals(FloorStatus.IDLE, core.getRoomFloorState(7L)?.status)
    assertNull(core.nextTickDelayMs(nowMs))

    // PTT down -> TALKING -> nextTickDelayMs <= 50
    core.pttDown(7L, nowMs = nowMs)
    val delayTalking = core.nextTickDelayMs(nowMs)
    assertNotNull(delayTalking)
    assertTrue(delayTalking!! in 0L..50L)

    // Voice frame rejected when > 1152 bytes
    assertFalse(core.sendVoiceFrame(7L, ByteArray(1153), nowMs))
    assertTrue(core.sendVoiceFrame(7L, ByteArray(60), nowMs))

    // PTT up -> IDLE -> nextTickDelayMs returns null again
    core.pttUp(7L, nowMs + 100L)
    assertEquals(FloorStatus.IDLE, core.getRoomFloorState(7L)?.status)
    assertNull(core.nextTickDelayMs(nowMs + 100L))
  }

  @Test
  fun throwingSinkOrUdpOutNeverEscapesOnDatagramOrOnTick() {
    val teamId = ByteArray(32) { 0x55 }
    val roomKey = ByteArray(32) { 0x66 }
    val localPeerId = ByteArray(32) { 0x01 }
    val remotePeerId = ByteArray(32) { 0x02 }

    val core = EngineCore(
      udpOut = { _, _, _ -> throw RuntimeException("socket exploded") },
      clock = { 1000L },
      random = seededRandom(3L),
      sink = { throw IllegalStateException("sink exploded") }
    )
    core.setLocalIdentity(localPeerId, localPeerId.copyOfRange(0, 8), FloorPriority.NORMAL, teamId)
    core.setRoomKey(1L, 0, roomKey)
    core.onPeerDiscovered(DiscoveryCodec.build(remotePeerId, teamId, 50005, 50015), "10.0.0.2", 1000L)

    core.pttDown(1L, nowMs = 1000L)
    assertTrue(core.getStatsSnapshot().txSendErrors > 0L)

    val startRemote = PacketCrypto.sealPacket(
      FloorPacket(CommonHeader(PacketFlags.SECURE, remotePeerId.copyOfRange(0, 8), 1L, 0, 1L), FloorAction.START, FloorPriority.EMERGENCY, 1, 1L),
      roomKey
    )
    core.onDatagram("10.0.0.2", 50005, startRemote, 1050L)
    core.onTick(3000L)
    assertEquals(FloorStatus.IDLE, core.getRoomFloorState(1L)?.status)
  }
}
