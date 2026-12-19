package com.abinath.wifitalkie.wtengine.engine.android.net

import com.abinath.wifitalkie.wtengine.engine.core.net.DiscoveryCodec
import com.abinath.wifitalkie.wtengine.engine.core.net.DiscoveryRecord
import com.abinath.wifitalkie.wtengine.engine.core.net.EngineClock
import com.abinath.wifitalkie.wtengine.engine.core.net.EngineCore
import com.abinath.wifitalkie.wtengine.engine.core.net.EngineRandom
import com.abinath.wifitalkie.wtengine.engine.core.net.EngineSinkEvent
import com.abinath.wifitalkie.wtengine.engine.core.net.PeerTable
import com.abinath.wifitalkie.wtengine.engine.core.net.UdpSendResult
import com.abinath.wifitalkie.wtengine.engine.core.net.VoiceRxStatsTracker
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorPriority
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolHelpers
import com.abinath.wifitalkie.wtengine.engine.core.session.OpenResult
import com.abinath.wifitalkie.wtengine.engine.core.session.SealResult
import com.abinath.wifitalkie.wtengine.engine.core.session.SecureChannel
import com.abinath.wifitalkie.wtengine.engine.core.session.SessionConstants
import com.abinath.wifitalkie.wtengine.engine.core.session.SessionFrameType
import com.abinath.wifitalkie.wtengine.engine.core.session.SessionFrames
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.DataInputStream
import java.net.Socket
import java.nio.ByteBuffer
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

class TcpLinkRelayAndLivenessTest {
  private fun makePeerIdHex(seed: Int): String =
    ProtocolHelpers.bytesToHex(ByteArray(32) { i -> ((seed * 31 + i) and 0xFF).toByte() })

  private fun makeHandshakeFrame(type: Int, bodySize: Int, seed: Int): ByteArray {
    val header = SessionFrames.buildSessionHeader(type, bodySize)
    val body = ByteArray(bodySize) { i -> ((seed + i * 7) and 0xFF).toByte() }
    return header + body
  }

  private fun awaitCondition(timeoutMs: Long = 5_000L, predicate: () -> Boolean) {
    val deadline = System.currentTimeMillis() + timeoutMs
    while (!predicate() && System.currentTimeMillis() < deadline) {
      Thread.sleep(10)
    }
    assertTrue("Timed out waiting for condition", predicate())
  }

  @Test
  fun handshakeRelayByteExactBothWaysAnd1000MessagesEachWayIncluding0_1_4096() {
    val nowMs = AtomicLong(10_000L)
    val clientEvents = CopyOnWriteArrayList<TcpManagerEvent>()
    val serverEvents = CopyOnWriteArrayList<TcpManagerEvent>()

    val clientHsFrames = CopyOnWriteArrayList<ByteArray>()
    val serverHsFrames = CopyOnWriteArrayList<ByteArray>()
    val clientMsgs = CopyOnWriteArrayList<ByteArray>()
    val serverMsgs = CopyOnWriteArrayList<ByteArray>()
    val serverLinkIdRef = AtomicReference<String?>(null)
    val clientOpenedLatch = CountDownLatch(1)
    val serverOpenedLatch = CountDownLatch(1)
    val clientEstLatch = CountDownLatch(1)
    val serverEstLatch = CountDownLatch(1)

    val server = TcpLinkManager(
      clock = EngineClock { nowMs.get() },
      onEvent = { ev ->
        serverEvents.add(ev)
        when (ev) {
          is TcpManagerEvent.LinkOpened -> {
            serverLinkIdRef.set(ev.linkId)
            serverOpenedLatch.countDown()
          }
          is TcpManagerEvent.HandshakeFrame -> serverHsFrames.add(ev.frame)
          is TcpManagerEvent.LinkEstablished -> serverEstLatch.countDown()
          is TcpManagerEvent.MessageReceived -> serverMsgs.add(ev.message)
          else -> Unit
        }
      },
      socketReadPollMs = 50
    )
    val client = TcpLinkManager(
      clock = EngineClock { nowMs.get() },
      onEvent = { ev ->
        clientEvents.add(ev)
        when (ev) {
          is TcpManagerEvent.LinkOpened -> clientOpenedLatch.countDown()
          is TcpManagerEvent.HandshakeFrame -> clientHsFrames.add(ev.frame)
          is TcpManagerEvent.LinkEstablished -> clientEstLatch.countDown()
          is TcpManagerEvent.MessageReceived -> clientMsgs.add(ev.message)
          else -> Unit
        }
      },
      socketReadPollMs = 50
    )

    val serverPort = server.start(0)
    client.start(0)
    try {
      val peerBHex = makePeerIdHex(2)
      val peerAHex = makePeerIdHex(1)
      val connRes = client.connectLink("127.0.0.1", serverPort, peerBHex)
      assertTrue(connRes is TcpConnectResult.Ok)
      val clientLinkId = (connRes as TcpConnectResult.Ok).linkId

      assertTrue(clientOpenedLatch.await(2, TimeUnit.SECONDS))
      assertTrue(serverOpenedLatch.await(2, TimeUnit.SECONDS))
      val serverLinkId = serverLinkIdRef.get()!!

      // Exact byte-for-byte HS1 -> HS2 -> HS3 relay
      val hs1 = makeHandshakeFrame(SessionFrameType.HS1, SessionConstants.HS1_BODY_SIZE, 11)
      val hs2 = makeHandshakeFrame(SessionFrameType.HS2, 310, 22)
      val hs3 = makeHandshakeFrame(SessionFrameType.HS3, 250, 33)

      assertEquals(TcpLinkActionResult.Ok, client.sendHandshakeFrame(clientLinkId, hs1))
      awaitCondition { serverHsFrames.size == 1 }
      assertArrayEquals(hs1, serverHsFrames[0])

      assertEquals(TcpLinkActionResult.Ok, server.sendHandshakeFrame(serverLinkId, hs2))
      awaitCondition { clientHsFrames.size == 1 }
      assertArrayEquals(hs2, clientHsFrames[0])

      assertEquals(TcpLinkActionResult.Ok, client.sendHandshakeFrame(clientLinkId, hs3))
      awaitCondition { serverHsFrames.size == 2 }
      assertArrayEquals(hs3, serverHsFrames[1])

      // Install mirrored 32-byte keys (high-entropy deterministic bytes, distinct from peerIds)
      val kI2R = ByteArray(32) { i -> (((i * 137 + 0xA5) xor 0x3C) and 0xFF).toByte() }
      val kR2I = ByteArray(32) { i -> (((i * 193 + 0x5A) xor 0x69) and 0xFF).toByte() }
      val kI2RHex = ProtocolHelpers.bytesToHex(kI2R)
      val kR2IHex = ProtocolHelpers.bytesToHex(kR2I)

      // Initiator installs keys and immediately sends first message even while responder hasn't installed yet!
      assertEquals(TcpLinkActionResult.Ok, client.setSessionKeys(clientLinkId, "initiator", kI2R, kR2I, peerBHex))
      assertTrue(clientEstLatch.await(2, TimeUnit.SECONDS))

      // setSessionKeys twice rejected!
      assertEquals(
        TcpLinkActionResult.Err(TcpLinkPolicy.REASON_INVALID_PHASE),
        client.setSessionKeys(clientLinkId, "initiator", kI2R, kR2I, peerBHex)
      )

      // Oversized message (> 65,535 B app payload) rejected without closing channel
      assertEquals(65_535, TcpLinkManager.MAX_APP_MESSAGE_BYTES)
      assertEquals(
        TcpLinkActionResult.Err(TcpLinkManager.REASON_MESSAGE_TOO_LARGE),
        client.sendMessage(clientLinkId, ByteArray(65_536) { 1 })
      )

      // Send 0-byte msg BEFORE server finishes setSessionKeys to verify HS3->ESTABLISHED race safety!
      assertEquals(TcpLinkActionResult.Ok, client.sendMessage(clientLinkId, ByteArray(0)))

      // Now responder installs keys -> responder wakes from HS3 pause and decrypts message 0 cleanly!
      assertEquals(TcpLinkActionResult.Ok, server.setSessionKeys(serverLinkId, "responder", kR2I, kI2R, peerAHex))
      assertTrue(serverEstLatch.await(2, TimeUnit.SECONDS))

      // Exchange 1,000 messages each way including sizes 0, 1, 4,096
      val expectedToServer = mutableListOf<ByteArray>()
      expectedToServer.add(ByteArray(0)) // already sent above
      val expectedToClient = mutableListOf<ByteArray>()

      for (i in 1 until 1_000) {
        val len = when (i % 5) {
          0 -> 0
          1 -> 1
          2 -> 4_096
          3 -> if (i % 50 == 3) 65_535 else 64 // max: 4 RECORD fragments
          else -> if (i % 50 == 4) 16_383 else 512 // inner tag makes this exactly 1 full chunk
        }
        val msgC = ByteArray(len) { idx -> ((i * 13 + idx) and 0xFF).toByte() }
        expectedToServer.add(msgC)
        var sent = client.sendMessage(clientLinkId, msgC)
        while (sent == TcpLinkActionResult.Err(TcpLinkManager.REASON_WRITE_QUEUE_FULL)) {
          Thread.sleep(2)
          sent = client.sendMessage(clientLinkId, msgC)
        }
        assertEquals("client send #$i", TcpLinkActionResult.Ok, sent)
      }

      for (i in 0 until 1_000) {
        val len = when (i % 5) {
          0 -> 0
          1 -> 1
          2 -> 4_096
          3 -> if (i % 50 == 3) 65_535 else 37
          else -> if (i % 50 == 4) 16_384 else 1_024 // 16,385 B framed -> 2 fragments
        }
        val msgS = ByteArray(len) { idx -> ((i * 29 + idx + 7) and 0xFF).toByte() }
        expectedToClient.add(msgS)
        var sent = server.sendMessage(serverLinkId, msgS)
        while (sent == TcpLinkActionResult.Err(TcpLinkManager.REASON_WRITE_QUEUE_FULL)) {
          Thread.sleep(2)
          sent = server.sendMessage(serverLinkId, msgS)
        }
        assertEquals("server send #$i", TcpLinkActionResult.Ok, sent)
      }

      awaitCondition(10_000L) { serverMsgs.size == 1_000 && clientMsgs.size == 1_000 }
      for (i in 0 until 1_000) {
        assertArrayEquals("server recv #$i", expectedToServer[i], serverMsgs[i])
        assertArrayEquals("client recv #$i", expectedToClient[i], clientMsgs[i])
      }

      // Secret hygiene: no key bytes in any emitted event or stats snapshot!
      val allDump = (clientEvents + serverEvents).joinToString("\n") + "\n" +
        client.statsSnapshot().toString() + "\n" + server.statsSnapshot().toString()
      val lower = allDump.lowercase()
      assertFalse(lower.contains(kI2RHex))
      assertFalse(lower.contains(kR2IHex))
      assertFalse(lower.contains(kI2RHex.substring(0, 16)))
      assertFalse(lower.contains(kR2IHex.substring(0, 16)))
    } finally {
      client.stop()
      server.stop()
    }
  }

  @Test
  fun recordTamperDuplicateAndDroppedCounterCloseWithRecordFatal() {
    val nowMs = AtomicLong(1_000L)
    val kC2S = ByteArray(32) { i -> (0x10 + i).toByte() }
    val kS2C = ByteArray(32) { i -> (0x90 + i).toByte() }

    fun runAttack(mode: String) {
      val closedReason = AtomicReference<String?>(null)
      val serverLinkIdRef = AtomicReference<String?>(null)
      val openedLatch = CountDownLatch(1)
      val closedLatch = CountDownLatch(1)

      val server = TcpLinkManager(
        clock = EngineClock { nowMs.get() },
        onEvent = { ev ->
          when (ev) {
            is TcpManagerEvent.LinkOpened -> {
              serverLinkIdRef.set(ev.linkId)
              openedLatch.countDown()
            }
            is TcpManagerEvent.LinkClosed -> {
              closedReason.set(ev.reason)
              closedLatch.countDown()
            }
            else -> Unit
          }
        },
        socketReadPollMs = 50
      )
      val port = server.start(0)
      try {
        Socket("127.0.0.1", port).use { sock ->
          sock.tcpNoDelay = true
          assertTrue(openedLatch.await(2, TimeUnit.SECONDS))
          val linkId = serverLinkIdRef.get()!!
          assertEquals(
            TcpLinkActionResult.Ok,
            server.setSessionKeys(linkId, "responder", kS2C, kC2S, makePeerIdHex(7))
          )

          val rawChan = SecureChannel(sendKey = kC2S, recvKey = kS2C)
          val f0 = (rawChan.seal(byteArrayOf(0x01, 0x41)) as SealResult.Ok).frames[0]
          val f1 = (rawChan.seal(byteArrayOf(0x01, 0x42)) as SealResult.Ok).frames[0]
          val out = sock.getOutputStream()

          when (mode) {
            "flip" -> {
              val bad = f0.copyOf()
              bad[bad.size - 1] = (bad[bad.size - 1].toInt() xor 0x01).toByte()
              out.write(bad)
            }
            "duplicate" -> {
              out.write(f0)
              out.write(f0)
            }
            "drop" -> {
              // Skip f0 (counter 0) and deliver f1 (counter 1) directly
              out.write(f1)
            }
          }
          out.flush()
          assertTrue("Mode $mode should close link", closedLatch.await(2, TimeUnit.SECONDS))
          assertEquals("Mode $mode reason", TcpLinkManager.REASON_RECORD_FATAL, closedReason.get())
          assertEquals(1L, server.statsSnapshot().closedFatal)
        }
      } finally {
        server.stop()
      }
    }

    runAttack("flip")
    runAttack("duplicate")
    runAttack("drop")
  }

  @Test
  fun duplicateEstablishedLinkReplacesOlderKeepsNewerAndCountsIt() {
    val nowMs = AtomicLong(1_000L)
    val serverLinkIds = CopyOnWriteArrayList<String>()
    val serverEvents = CopyOnWriteArrayList<TcpManagerEvent>()
    val server = TcpLinkManager(
      clock = EngineClock { nowMs.get() },
      onEvent = { ev ->
        serverEvents.add(ev)
        if (ev is TcpManagerEvent.LinkOpened) serverLinkIds.add(ev.linkId)
      },
      socketReadPollMs = 50
    )
    val port = server.start(0)
    try {
      val peerHex = makePeerIdHex(42)
      val k1 = ByteArray(32) { 1 }
      val k2 = ByteArray(32) { 2 }
      Socket("127.0.0.1", port).use { s1 ->
        Socket("127.0.0.1", port).use { s2 ->
          awaitCondition { serverLinkIds.size == 2 }
          val id1 = serverLinkIds[0]
          val id2 = serverLinkIds[1]

          assertEquals(TcpLinkActionResult.Ok, server.setSessionKeys(id1, "responder", k1, k2, peerHex))
          // Second link for same peer -> newest wins: older link closes REPLACED_BY_NEWER_LINK.
          assertEquals(TcpLinkActionResult.Ok, server.setSessionKeys(id2, "responder", k1, k2, peerHex))
          assertEquals(1, server.statsSnapshot().establishedLinks)
          assertEquals(1L, server.statsSnapshot().duplicateLinksClosed)
          val closeIdx = serverEvents.indexOfFirst {
            it is TcpManagerEvent.LinkClosed &&
              it.linkId == id1 &&
              it.reason == TcpLinkPolicy.REASON_REPLACED_BY_NEWER_LINK &&
              it.wasEstablished
          }
          val estIdx = serverEvents.indexOfFirst {
            it is TcpManagerEvent.LinkEstablished && it.linkId == id2 && it.peerIdHex == peerHex
          }
          assertTrue("old link closed as replaced", closeIdx >= 0)
          assertTrue("old link closes before the new one is announced", estIdx > closeIdx)
          assertFalse(serverEvents.any { it is TcpManagerEvent.LinkClosed && it.linkId == id2 })
          // Old socket sees EOF; new link can carry app messages.
          s1.soTimeout = 1_500
          assertEquals(-1, s1.getInputStream().read())
          assertFalse(s2.isClosed)
          assertEquals(TcpLinkActionResult.Ok, server.sendMessage(id2, byteArrayOf(7)))
        }
      }
    } finally {
      server.stop()
    }
  }

  @Test
  fun sixteenEstablishedLinksAcceptedSeventeenthRefusedAndThreadsReturnToBaseline() {
    val nowMs = AtomicLong(1_000L)
    val openedQueue = CopyOnWriteArrayList<String>()
    val server = TcpLinkManager(
      clock = EngineClock { nowMs.get() },
      onEvent = { ev ->
        if (ev is TcpManagerEvent.LinkOpened) openedQueue.add(ev.linkId)
      },
      socketReadPollMs = 50
    )

    // Warm baseline before starting server
    val baselineWtThreads = Thread.getAllStackTraces().keys.count { it.name.startsWith("wt-tcp-") }
    assertEquals(0, baselineWtThreads)

    val port = server.start(0)
    val clientSockets = mutableListOf<Socket>()
    try {
      val k1 = ByteArray(32) { 0x33 }
      val k2 = ByteArray(32) { 0x44 }

      // Open and establish 16 links in batches of 4 (respecting 4-handshake cap)
      for (i in 0 until 16) {
        val sock = Socket("127.0.0.1", port)
        clientSockets.add(sock)
        awaitCondition { openedQueue.size == i + 1 }
        val linkId = openedQueue[i]
        val peerHex = makePeerIdHex(100 + i)
        assertEquals(TcpLinkActionResult.Ok, server.setSessionKeys(linkId, "responder", k1, k2, peerHex))
      }
      assertEquals(16, server.statsSnapshot().activeLinks)
      assertEquals(16, server.statsSnapshot().establishedLinks)

      // 17th connection must be refused by LINK_CAP_REACHED
      Socket("127.0.0.1", port).use { s17 ->
        s17.soTimeout = 1_500
        assertEquals(-1, s17.getInputStream().read())
      }
      awaitCondition { server.statsSnapshot().rejectedLinkCap >= 1L }
      assertEquals(16, server.statsSnapshot().activeLinks)

      // Close all 16 links cleanly
      for (id in openedQueue) {
        server.closeLink(id, "TEST_DONE")
      }
      clientSockets.forEach { runCatching { it.close() } }
      awaitCondition { server.statsSnapshot().activeLinks == 0 }
    } finally {
      clientSockets.forEach { runCatching { it.close() } }
      server.stop()
    }

    // All wt-tcp-* threads must terminate and return to baseline 0
    awaitCondition(2_000L) {
      Thread.getAllStackTraces().keys.count { it.name.startsWith("wt-tcp-") } == 0
    }
    assertEquals(0, Thread.getAllStackTraces().keys.count { it.name.startsWith("wt-tcp-") })
  }

  @Test
  fun peerLivenessRulesKeepOpenLinkAndNsdAliveExpireFallbackAndResetOnNetworkChange() {
    val teamId = ByteArray(32) { 0x55 }
    val tag = DiscoveryCodec.computeTeamTagHex(teamId)
    val localPeer = makePeerIdHex(1)
    val peerA = makePeerIdHex(2)
    val peerB = makePeerIdHex(3)

    val table = PeerTable(localTeamTagHex = tag, localPeerIdHex = localPeer, peerTtlMs = 30_000L)

    // Peer A discovered via NSD (nsdPresent = true) -> stays alive even 5 minutes later!
    table.upsertDiscovered(DiscoveryRecord(1, peerA, 50005, 50015, tag), "10.0.0.2", 1_000L, nsdPresent = true)
    assertEquals(1, table.livePeers(301_000L).size)
    assertTrue(table.pruneExpired(301_000L).isEmpty())

    // Mark link open on A, then NSD lost -> STILL alive because linkOpen == true!
    assertTrue(table.markLinkOpen(peerA, open = true, nowMs = 301_000L))
    assertTrue(table.markNsdLost(peerA, nowMs = 302_000L))
    assertEquals(1, table.livePeers(600_000L).size)
    assertTrue(table.pruneExpired(600_000L).isEmpty())

    // Authenticated UDP from matching address refreshes lastSeenMs when link closes
    assertTrue(table.markLinkOpen(peerA, open = false, nowMs = 600_000L))
    assertTrue(table.verifySourceAddress(peerA.substring(0, 16), "10.0.0.2", 50005, 620_000L))
    assertEquals(1, table.livePeers(649_999L).size)
    // Expires by fallback TTL only when nothing refreshes for 30,000 ms
    assertEquals(0, table.livePeers(650_000L).size)
    assertEquals(listOf(peerA), table.pruneExpired(650_000L).map { it.peerIdHex })

    // Peer B present -> network change immediately drops all addresses
    table.upsertDiscovered(DiscoveryRecord(1, peerB, 50005, 50015, tag), "10.0.0.3", 700_000L, nsdPresent = true)
    assertEquals(1, table.size())
    val dropped = table.onNetworkChanged()
    assertEquals(1, dropped.size)
    assertEquals(0, table.size())

    // VoiceRxStatsTracker computes frames, seq gaps, and inter-arrival mean/p95/max
    val rxStats = VoiceRxStatsTracker()
    val shortB = peerB.substring(0, 16)
    rxStats.recordFrame(1L, shortB, sessionId = 10L, seq = 0L, nowMs = 1_000L)
    rxStats.recordFrame(1L, shortB, sessionId = 10L, seq = 1L, nowMs = 1_020L) // dt=20
    rxStats.recordFrame(1L, shortB, sessionId = 10L, seq = 4L, nowMs = 1_080L) // 2 missing seqs, dt=60
    rxStats.recordFrame(1L, shortB, sessionId = 10L, seq = 5L, nowMs = 1_100L) // dt=20
    val snap = rxStats.snapshot()
    assertEquals(1, snap.size)
    assertEquals(4L, snap[0].framesReceived)
    assertEquals(2L, snap[0].seqGaps)
    assertEquals(100.0 / 3.0, snap[0].interArrivalMeanMs, 0.01)
    assertEquals(60.0, snap[0].interArrivalMaxMs, 0.01)
    assertEquals(60.0, snap[0].interArrivalP95Ms, 0.01)
  }

  @Test
  fun engineCoreTracksVoiceRxStatsAndLivenessWithoutAndroidImports() {
    val teamId = ByteArray(32) { 0x11 }
    val localPeer = ByteArray(32) { 0x22 }
    val remotePeer = ByteArray(32) { 0x33 }
    val roomKey = ByteArray(32) { 0x77 }
    val clockMs = AtomicLong(1_000L)
    val sent = CopyOnWriteArrayList<ByteArray>()

    val txCore = EngineCore(
      udpOut = { _, _, bytes ->
        sent.add(bytes)
        UdpSendResult.Ok
      },
      clock = { clockMs.get() },
      random = EngineRandom { n -> ByteArray(n) { (it + 1).toByte() } },
      sink = {}
    )
    val rxCore = EngineCore(
      udpOut = { _, _, _ -> UdpSendResult.Ok },
      clock = { clockMs.get() },
      random = EngineRandom { n -> ByteArray(n) { (it + 9).toByte() } },
      sink = {}
    )

    txCore.setLocalIdentity(remotePeer, remotePeer.copyOfRange(0, 8), FloorPriority.NORMAL, teamId)
    txCore.setRoomKey(1L, 0, roomKey)
    txCore.onPeerDiscovered(DiscoveryCodec.build(localPeer, teamId, 50005, 50015), "10.0.0.1", 1_000L, nsdPresent = true)

    rxCore.setLocalIdentity(localPeer, localPeer.copyOfRange(0, 8), FloorPriority.NORMAL, teamId)
    rxCore.setRoomKey(1L, 0, roomKey)
    rxCore.onPeerDiscovered(DiscoveryCodec.build(remotePeer, teamId, 50005, 50015), "10.0.0.2", 1_000L, nsdPresent = true)

    txCore.pttDown(1L, nowMs = 1_000L)
    for (i in 0 until 10) {
      clockMs.set(1_000L + i * 20L)
      assertTrue(txCore.sendVoiceFrame(1L, ByteArray(60) { i.toByte() }, clockMs.get()))
    }

    // Deliver all sealed frames to rxCore
    var t = 1_000L
    for (pkt in sent) {
      rxCore.onDatagram("10.0.0.2", 50005, pkt, t)
      t += 20L
    }

    val voiceStats = rxCore.getVoiceRxStatsSnapshot()
    assertEquals(1, voiceStats.size)
    assertEquals(10L, voiceStats[0].framesReceived)
    assertEquals(0L, voiceStats[0].seqGaps)
    assertNotNull(rxCore.getPeer(ProtocolHelpers.bytesToHex(remotePeer)))
    assertTrue(rxCore.onNetworkChanged().size == 1)
    assertEquals(0, rxCore.peerCount())
  }

  @Test
  fun idleKeepalivePingPongKeepsEstablishedLinkAliveBeyondMultipleIntervals() {
    val serverLinkIdRef = AtomicReference<String?>(null)
    val serverOpened = CountDownLatch(1)
    val clientOpened = CountDownLatch(1)
    val serverMsgs = CopyOnWriteArrayList<ByteArray>()
    val clientMsgs = CopyOnWriteArrayList<ByteArray>()

    val wallClock = EngineClock { System.currentTimeMillis() }
    val server = TcpLinkManager(
      clock = wallClock,
      onEvent = { ev ->
        when (ev) {
          is TcpManagerEvent.LinkOpened -> {
            serverLinkIdRef.set(ev.linkId)
            serverOpened.countDown()
          }
          is TcpManagerEvent.MessageReceived -> serverMsgs.add(ev.message)
          else -> Unit
        }
      },
      socketReadPollMs = 50,
      keepaliveIdleMs = 150L
    )
    val client = TcpLinkManager(
      clock = wallClock,
      onEvent = { ev ->
        when (ev) {
          is TcpManagerEvent.LinkOpened -> clientOpened.countDown()
          is TcpManagerEvent.MessageReceived -> clientMsgs.add(ev.message)
          else -> Unit
        }
      },
      socketReadPollMs = 50,
      keepaliveIdleMs = 150L
    )

    val port = server.start(0)
    client.start(0)
    try {
      val peerA = makePeerIdHex(81)
      val peerB = makePeerIdHex(82)
      val cRes = client.connectLink("127.0.0.1", port, peerB) as TcpConnectResult.Ok
      assertTrue(clientOpened.await(2, TimeUnit.SECONDS))
      assertTrue(serverOpened.await(2, TimeUnit.SECONDS))
      val sId = serverLinkIdRef.get()!!

      val k1 = ByteArray(32) { i -> ((i * 73 + 11) and 0xFF).toByte() }
      val k2 = ByteArray(32) { i -> ((i * 41 + 29) and 0xFF).toByte() }
      assertEquals(TcpLinkActionResult.Ok, client.setSessionKeys(cRes.linkId, "initiator", k1, k2, peerB))
      assertEquals(TcpLinkActionResult.Ok, server.setSessionKeys(sId, "responder", k2, k1, peerA))

      // Sleep > 4x keepaliveIdleMs (650 ms vs 150 ms) with zero app traffic: PING/PONG keeps link alive!
      Thread.sleep(650)
      assertEquals(1, client.statsSnapshot().establishedLinks)
      assertEquals(1, server.statsSnapshot().establishedLinks)
      assertEquals(0L, client.statsSnapshot().closedTimeout)
      assertEquals(0L, server.statsSnapshot().closedTimeout)
      // Zero keepalive bytes leaked to app layer!
      assertEquals(0, clientMsgs.size)
      assertEquals(0, serverMsgs.size)

      // Link still delivers real app traffic afterwards
      assertEquals(TcpLinkActionResult.Ok, client.sendMessage(cRes.linkId, "still-alive".toByteArray()))
      awaitCondition { serverMsgs.size == 1 }
      assertEquals("still-alive", String(serverMsgs[0]))
    } finally {
      client.stop()
      server.stop()
    }
  }

  @Test
  fun oneWayTrafficKeepsHealthyLinkAliveBeyondMultipleIntervals() {
    val wallClock = EngineClock { System.currentTimeMillis() }
    val serverLinkIdRef = AtomicReference<String?>(null)
    val clientOpened = CountDownLatch(1)
    val closedReasons = CopyOnWriteArrayList<String>()
    val serverMsgs = CopyOnWriteArrayList<ByteArray>()
    val server = TcpLinkManager(
      clock = wallClock,
      onEvent = { ev ->
        when (ev) {
          is TcpManagerEvent.LinkOpened -> serverLinkIdRef.set(ev.linkId)
          is TcpManagerEvent.MessageReceived -> serverMsgs.add(ev.message)
          is TcpManagerEvent.LinkClosed -> closedReasons.add("server ${ev.reason}")
          else -> Unit
        }
      },
      socketReadPollMs = 50,
      keepaliveIdleMs = 400L
    )
    val client = TcpLinkManager(
      clock = wallClock,
      onEvent = { ev ->
        when (ev) {
          is TcpManagerEvent.LinkOpened -> clientOpened.countDown()
          is TcpManagerEvent.LinkClosed -> closedReasons.add("client ${ev.reason}")
          else -> Unit
        }
      },
      socketReadPollMs = 50,
      keepaliveIdleMs = 400L
    )

    val port = server.start(0)
    client.start(0)
    try {
      val peerA = makePeerIdHex(91)
      val peerB = makePeerIdHex(92)
      val cRes = client.connectLink("127.0.0.1", port, peerB) as TcpConnectResult.Ok
      assertTrue(clientOpened.await(2, TimeUnit.SECONDS))
      awaitCondition { serverLinkIdRef.get() != null }
      val k1 = ByteArray(32) { i -> ((i * 73 + 11) and 0xFF).toByte() }
      val k2 = ByteArray(32) { i -> ((i * 41 + 29) and 0xFF).toByte() }
      assertEquals(TcpLinkActionResult.Ok, client.setSessionKeys(cRes.linkId, "initiator", k1, k2, peerB))
      assertEquals(
        TcpLinkActionResult.Ok,
        server.setSessionKeys(serverLinkIdRef.get()!!, "responder", k2, k1, peerA)
      )

      // Far more than one message per idle period, for five periods; the server never sends one.
      for (i in 0 until 20) {
        client.sendMessage(cRes.linkId, byteArrayOf(i.toByte()))
        Thread.sleep(100)
      }
      assertEquals(emptyList<String>(), closedReasons.toList())
      awaitCondition { serverMsgs.size == 20 }
    } finally {
      client.stop()
      server.stop()
    }
  }

  /**
   * Runs a manager against a bare socket that counts the pings it gets. `body` gets the manager, the
   * link id and the two counters (pings, application messages).
   */
  private fun withRawPeer(
    idleMs: Long,
    answerPings: Boolean,
    closedReason: AtomicReference<String?>,
    body: (TcpLinkManager, String, AtomicLong, AtomicLong) -> Unit
  ) {
    val kC2S = ByteArray(32) { i -> (0x10 + i).toByte() }
    val kS2C = ByteArray(32) { i -> (0x90 + i).toByte() }
    val linkIdRef = AtomicReference<String?>(null)
    val pings = AtomicLong()
    val messages = AtomicLong()
    val server = TcpLinkManager(
      clock = EngineClock { System.currentTimeMillis() },
      onEvent = { ev ->
        when (ev) {
          is TcpManagerEvent.LinkOpened -> linkIdRef.set(ev.linkId)
          is TcpManagerEvent.LinkClosed -> closedReason.set(ev.reason)
          else -> Unit
        }
      },
      socketReadPollMs = 50,
      keepaliveIdleMs = idleMs
    )
    val port = server.start(0)
    try {
      Socket("127.0.0.1", port).use { sock ->
        sock.tcpNoDelay = true
        awaitCondition { linkIdRef.get() != null }
        val chan = SecureChannel(sendKey = kC2S, recvKey = kS2C)
        val reader = Thread {
          runCatching {
            val input = DataInputStream(sock.getInputStream())
            while (true) {
              val header = ByteArray(SessionConstants.SESSION_FRAME_HEADER_SIZE)
              input.readFully(header)
              val record = ByteArray(ByteBuffer.wrap(header, 2, 4).int)
              input.readFully(record)
              val inner = (chan.open(header + record) as OpenResult.Opened).message
              if (inner[0] == 0x01.toByte()) messages.incrementAndGet()
              if (inner[0] == 0x00.toByte()) {
                pings.incrementAndGet()
                if (answerPings) {
                  val pong = chan.seal(byteArrayOf(0x02)) as SealResult.Ok
                  pong.frames.forEach { sock.getOutputStream().write(it) }
                }
              }
            }
          }
        }
        reader.isDaemon = true
        reader.start()
        assertEquals(
          TcpLinkActionResult.Ok,
          server.setSessionKeys(linkIdRef.get()!!, "responder", kS2C, kC2S, makePeerIdHex(7))
        )
        body(server, linkIdRef.get()!!, pings, messages)
      }
    } finally {
      server.stop()
    }
  }

  @Test
  fun silentPeerIsPingedOnceWhileSendingThenClosed() {
    val closedReason = AtomicReference<String?>(null)
    withRawPeer(idleMs = 400L, answerPings = false, closedReason = closedReason) { server, linkId, pings, messages ->
      val deadline = System.currentTimeMillis() + 5_000L
      while (closedReason.get() == null && System.currentTimeMillis() < deadline) {
        server.sendMessage(linkId, byteArrayOf(0x41))
        Thread.sleep(50)
      }
      assertEquals(TcpLinkManager.REASON_KEEPALIVE_TIMEOUT, closedReason.get())
      assertTrue(messages.get() > 0L)
      assertEquals(1L, pings.get())
    }
  }

  @Test
  fun idleLinkIsPingedAtMostOncePerIdlePeriod() {
    val closedReason = AtomicReference<String?>(null)
    val t0 = System.currentTimeMillis()
    withRawPeer(idleMs = 200L, answerPings = true, closedReason = closedReason) { _, _, pings, _ ->
      Thread.sleep(1_500)
      val seen = pings.get()
      assertEquals(null, closedReason.get())
      assertTrue("pings=$seen", seen > 1L)
      assertTrue("pings=$seen", seen <= (System.currentTimeMillis() - t0) / 200L)
    }
  }
}
