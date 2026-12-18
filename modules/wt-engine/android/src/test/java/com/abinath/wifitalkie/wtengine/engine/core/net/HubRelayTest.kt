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
import com.abinath.wifitalkie.wtengine.engine.core.protocol.VoicePacket
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** Phone hub bridge, voice half (ADR-052): an EngineCore wired to a HubRelay as the runtime does. */
class HubRelayTest {
  private var nowMs = 10_000L
  private val teamId = ByteArray(32) { 0x11 }
  private val roomKey = ByteArray(32) { 0x22 }
  private val localPeerId = ByteArray(32) { 0x01 }
  private val lanPeerId = ByteArray(32) { 0x0A }
  private val remoteShort = ByteArray(8) { 0x7E } // a teammate at the other site

  /** (ip, bytes) of every LAN datagram. */
  private val lanSent = mutableListOf<Pair<String, ByteArray>>()
  /** (linkId, message) of every hub-link message. */
  private val linkSent = mutableListOf<Pair<String, ByteArray>>()
  private val events = mutableListOf<EngineSinkEvent>()
  private lateinit var core: EngineCore
  private lateinit var relay: HubRelay

  @Before
  fun setUp() {
    core = EngineCore(
      udpOut = { ip, _, bytes ->
        lanSent.add(ip to bytes)
        UdpSendResult.Ok
      },
      clock = { nowMs },
      random = { n -> ByteArray(n) { 7 } },
      sink = { events.add(it) }
    )
    relay = HubRelay(
      sendToLink = { id, m ->
        linkSent.add(id to m)
        true
      },
      relayToLan = { wire, repeat -> core.relayToLan(wire, repeat, nowMs) },
      ingest = { wire, src -> core.onDatagram("", 0, wire, nowMs, source = src) }
    )
    core.packetTap = { b, t, s -> relay.onPacket(b, t, s) }
    core.setLocalIdentity(localPeerId, localPeerId.copyOfRange(0, 8), FloorPriority.NORMAL, teamId)
    core.setRoomKey(1L, 0, roomKey)
    core.onPeerDiscovered(DiscoveryCodec.build(lanPeerId, teamId, 50005, 50015), "10.0.0.10", nowMs)
  }

  private fun tunnel(packet: ByteArray): ByteArray =
    byteArrayOf(HubRelay.HUB_CHANNEL, HubRelay.OP_UDP) + packet

  private fun remoteStart(seq: Long = 1L): ByteArray = PacketCrypto.sealPacket(
    FloorPacket(
      CommonHeader(PacketFlags.SECURE, remoteShort, 1L, 0, 500L),
      FloorAction.START,
      FloorPriority.NORMAL,
      1,
      seq
    ),
    roomKey
  )

  private fun remoteVoice(seq: Long, payload: ByteArray): ByteArray = PacketCrypto.sealPacket(
    VoicePacket(
      CommonHeader(PacketFlags.SECURE, remoteShort, 1L, 0, 500L),
      seq,
      seq * 320L,
      AudioCodec.OPUS_16KHZ_MONO_20MS,
      payload
    ),
    roomKey
  )

  @Test
  fun tunnelledPacketsPlayHereGoToTheLanAndToOtherHubsButNeverBack() {
    relay.setHubLinks(listOf("hubA", "hubB"))
    val start = remoteStart()

    assertTrue(relay.onLinkMessage("hubA", tunnel(start)))
    assertEquals(FloorStatus.RECEIVING, core.getRoomFloorState(1L)?.status)
    // To the LAN phone 3x (the author's repeats were lost in the tunnel), unchanged.
    assertEquals(3, lanSent.size)
    lanSent.forEach { (ip, bytes) ->
      assertEquals("10.0.0.10", ip)
      assertArrayEquals(start, bytes)
    }
    // On to the other hub once, never back to the one it came from.
    assertEquals(listOf("hubB"), linkSent.map { it.first })
    assertArrayEquals(tunnel(start), linkSent[0].second)

    // Voice plays here and goes to the LAN once.
    lanSent.clear()
    linkSent.clear()
    assertTrue(relay.onLinkMessage("hubA", tunnel(remoteVoice(1L, byteArrayOf(4, 5, 6)))))
    val played = events.filterIsInstance<EngineSinkEvent.VoicePayload>()
    assertEquals(1, played.size)
    assertArrayEquals(byteArrayOf(4, 5, 6), played[0].bytes)
    assertEquals(1, lanSent.size)
    assertEquals(1, linkSent.size)

    // A duplicate (e.g. the same packet via the other hub) stops at the replay window.
    lanSent.clear()
    linkSent.clear()
    assertTrue(relay.onLinkMessage("hubB", tunnel(start)))
    assertEquals(0, lanSent.size)
    assertEquals(0, linkSent.size)
    assertEquals(
      1L,
      core.getStatsSnapshot().rxDropped[OpenPacketErrorReason.REPLAY_DUPLICATE.name] ?: 0L
    )
    // Tunnelled packets never count as address mismatches.
    assertEquals(0L, core.getStatsSnapshot().addressMismatches)

    val stats = relay.stats().associateBy { it.linkId }
    assertEquals(2L, stats.getValue("hubA").udpIn)
    assertEquals(1L, stats.getValue("hubB").udpIn)
    assertEquals(2L, stats.getValue("hubB").udpOut)
  }

  @Test
  fun lanAndOwnPacketsGoToHubsOnceAndOwnPacketsComingBackAreDropped() {
    relay.setHubLinks(listOf("hubA"))
    // A LAN teammate's START reaches the hub once and is not sent back to the LAN.
    val lanShort = lanPeerId.copyOfRange(0, 8)
    val lanStart = PacketCrypto.sealPacket(
      FloorPacket(CommonHeader(PacketFlags.SECURE, lanShort, 1L, 0, 9L), FloorAction.START, FloorPriority.NORMAL, 1, 1L),
      roomKey
    )
    core.onDatagram("10.0.0.10", 50005, lanStart, nowMs)
    assertEquals(0, lanSent.size)
    assertEquals(1, linkSent.size)
    assertArrayEquals(tunnel(lanStart), linkSent[0].second)
    // Its 2 repeats are replays: not forwarded again.
    core.onDatagram("10.0.0.10", 50005, lanStart, nowMs)
    core.onDatagram("10.0.0.10", 50005, lanStart, nowMs)
    assertEquals(1, linkSent.size)
    val stop = PacketCrypto.sealPacket(
      FloorPacket(CommonHeader(PacketFlags.SECURE, lanShort, 1L, 0, 9L), FloorAction.STOP, FloorPriority.NORMAL, 1, 2L),
      roomKey
    )
    core.onDatagram("10.0.0.10", 50005, stop, nowMs + 100L)

    // This phone talks: its START goes to the LAN 3x and to the hub once.
    lanSent.clear()
    linkSent.clear()
    nowMs += 1_000L
    core.pttDown(1L, nowMs = nowMs)
    assertEquals(3, lanSent.size)
    assertEquals(1, linkSent.size)
    val ownStart = linkSent[0].second.copyOfRange(2, linkSent[0].second.size)
    assertTrue(core.sendVoiceFrame(1L, byteArrayOf(1, 2), nowMs))
    assertEquals(2, linkSent.size)

    // The hub echoes our own packet back: dropped before decryption, never relayed.
    lanSent.clear()
    linkSent.clear()
    assertTrue(relay.onLinkMessage("hubA", tunnel(ownStart)))
    assertEquals(1L, core.getStatsSnapshot().rxDropped[EngineCore.DROP_OWN_PACKET])
    assertEquals(0, lanSent.size)
    assertEquals(0, linkSent.size)
  }

  @Test
  fun onlyHubLinksAndTheTunnelOpAreConsumed() {
    val start = remoteStart()
    // Not a hub link (yet): left for JS, nothing ingested.
    assertFalse(relay.onLinkMessage("phoneLink", tunnel(start)))
    assertEquals(FloorStatus.IDLE, core.getRoomFloorState(1L)?.status)

    relay.setHubLinks(listOf("hubA"))
    // Hub hello / presence and other channels go on to JS.
    assertFalse(relay.onLinkMessage("hubA", byteArrayOf(HubRelay.HUB_CHANNEL, 0x00, 1)))
    assertFalse(relay.onLinkMessage("hubA", byteArrayOf(HubRelay.HUB_CHANNEL, 0x02, 0)))
    assertFalse(relay.onLinkMessage("hubA", byteArrayOf(0x01, HubRelay.OP_UDP, 1)))
    assertFalse(relay.onLinkMessage("hubA", byteArrayOf(HubRelay.HUB_CHANNEL, HubRelay.OP_UDP)))

    // Junk inside the tunnel is consumed and dropped by the engine like a bad datagram.
    assertTrue(relay.onLinkMessage("hubA", tunnel(byteArrayOf(1, 2, 3))))
    assertEquals(0, lanSent.size)

    // Once the link closes it is no longer a hub link, and nothing more is sent to it.
    relay.removeLink("hubA")
    assertFalse(relay.isHubLink("hubA"))
    core.pttDown(1L, nowMs = nowMs)
    assertEquals(0, linkSent.size)
  }

  @Test
  fun setHubLinksKeepsCountersOfKeptLinksAndCapsTheList() {
    relay.setHubLinks(listOf("hubA"))
    relay.onLinkMessage("hubA", tunnel(remoteStart()))
    relay.setHubLinks(listOf("hubA", "hubB"))
    assertEquals(1L, relay.stats().first { it.linkId == "hubA" }.udpIn)
    relay.setHubLinks((1..20).map { "l$it" })
    assertEquals(HubRelay.MAX_HUB_LINKS, relay.stats().size)
  }
}
