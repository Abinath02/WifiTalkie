package com.abinath.wifitalkie.wtengine.engine.android.net

import com.abinath.wifitalkie.wtengine.engine.core.net.DiscoveryCodec
import com.abinath.wifitalkie.wtengine.engine.core.net.EngineClock
import com.abinath.wifitalkie.wtengine.engine.core.net.EngineCore
import com.abinath.wifitalkie.wtengine.engine.core.net.EngineRandom
import com.abinath.wifitalkie.wtengine.engine.core.net.EngineSinkEvent
import com.abinath.wifitalkie.wtengine.engine.core.net.UdpSendResult
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorPriority
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolHelpers
import com.abinath.wifitalkie.wtengine.engine.core.session.SessionConstants
import com.abinath.wifitalkie.wtengine.engine.core.session.SessionFrameType
import com.abinath.wifitalkie.wtengine.engine.core.session.SessionFrames
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.Socket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

class AndroidNetAdaptersTest {
  @Test
  fun nsdResolveQueue_goesOnWhenTheActiveServiceVanishes() {
    val queue = NsdResolveQueue<String>(keyOf = { it })
    val dead = queue.enqueue("dead")!!
    assertNull(queue.enqueue("alive"))
    assertTrue(queue.isActive(dead))

    val next = queue.remove("dead")
    assertEquals("alive", next?.key)
    assertFalse(queue.isActive(dead))
    // A late answer for the dead service changes nothing.
    assertNull(queue.onResolved("dead"))
    assertEquals("alive", queue.activeKey())

    // Removing one that only waits starts nothing.
    assertNull(queue.enqueue("third"))
    assertNull(queue.remove("third"))
    assertNull(queue.onResolved("alive"))
  }

  @Test
  fun nsdResolveQueueEnforcesSingleInFlightBackoffRetryAndRemoval() {
    val queue = NsdResolveQueue<String>(keyOf = { it }, maxRetries = 3, baseBackoffMs = 250L)

    val t1 = queue.enqueue("svc-a")
    assertNotNull(t1)
    assertEquals("svc-a", t1!!.key)
    assertEquals("svc-a", queue.activeKey())

    // Duplicate while active is ignored; second service is queued
    assertNull(queue.enqueue("svc-a"))
    assertNull(queue.enqueue("svc-b"))
    assertNull(queue.enqueue("svc-b"))
    assertEquals(1, queue.pendingSize())

    // Retryable failure (FAILURE_ALREADY_ACTIVE) yields backoff 250 ms and advances to svc-b
    val (outcome1, next1) = queue.onFailed("svc-a", retryable = true)
    assertTrue(outcome1 is NsdResolveQueue.FailureOutcome.RetryAfter)
    val retry1 = outcome1 as NsdResolveQueue.FailureOutcome.RetryAfter
    assertEquals(1, retry1.task.attempt)
    assertEquals(250L, retry1.delayMs)
    assertEquals("svc-b", next1?.key)

    // Resolving svc-b leaves queue idle, re-enqueuing retry1 starts immediately
    assertNull(queue.onResolved("svc-b"))
    assertEquals("svc-a", queue.enqueueRetry(retry1.task)?.key)

    // Exhaust retries (attempt 1 -> 2 -> 3 -> Dropped)
    val (o2, _) = queue.onFailed("svc-a", retryable = true)
    assertEquals(500L, (o2 as NsdResolveQueue.FailureOutcome.RetryAfter).delayMs)
    queue.enqueueRetry(o2.task)
    val (o3, _) = queue.onFailed("svc-a", retryable = true)
    assertEquals(750L, (o3 as NsdResolveQueue.FailureOutcome.RetryAfter).delayMs)
    queue.enqueueRetry(o3.task)
    val (o4, _) = queue.onFailed("svc-a", retryable = true)
    assertTrue(o4 is NsdResolveQueue.FailureOutcome.Dropped)

    // Removal and clear
    queue.enqueue("svc-c")
    queue.enqueue("svc-d")
    queue.remove("svc-d")
    assertEquals(0, queue.pendingSize())
    queue.clear()
    assertNull(queue.activeKey())
  }

  @Test
  fun tcpLinkPolicyEnforces16Total4HandshakeAndDeadlines() {
    val policy = TcpLinkPolicy(maxLinks = 16, maxHandshakeLinks = 4, handshakeTimeoutMs = 10_000L)

    // First 4 inbound links admitted in HANDSHAKE
    val first4 = (1..4).map { policy.tryAdmitInbound(1_000L) }
    assertTrue(first4.all { it is TcpAdmitResult.Admitted })

    // 5th inbound link rejected by handshake cap
    assertEquals(
      TcpAdmitResult.Rejected(TcpLinkPolicy.REASON_HANDSHAKE_CAP),
      policy.tryAdmitInbound(1_000L)
    )
    assertEquals(1L, policy.snapshot().rejectedHandshakeCap)

    // Mark first 4 ESTABLISHED -> frees handshake slots, up to 16 total links
    for (admit in first4) {
      assertTrue(policy.markEstablished((admit as TcpAdmitResult.Admitted).slot.linkId))
    }
    for (batch in 0 until 3) {
      val batchSlots = (1..4).map { policy.tryAdmitInbound(2_000L) as TcpAdmitResult.Admitted }
      if (batch < 2) {
        batchSlots.forEach { policy.markEstablished(it.slot.linkId) }
      }
    }
    assertEquals(16, policy.snapshot().activeLinks)
    assertEquals(4, policy.snapshot().handshakeLinks)

    // 17th link rejected by total link cap
    assertEquals(
      TcpAdmitResult.Rejected(TcpLinkPolicy.REASON_LINK_CAP),
      policy.tryAdmitInbound(3_000L)
    )
    assertEquals(1L, policy.snapshot().rejectedLinkCap)

    // Deadline expiry check
    assertTrue(policy.findExpiredHandshakeLinks(11_999L).isEmpty())
    assertEquals(4, policy.findExpiredHandshakeLinks(12_000L).size)
  }

  @Test
  fun eventThrottlerEnforcesMinimumInterval() {
    val throttler = EventThrottler(minIntervalMs = 500L)
    assertTrue(throttler.shouldEmit(1_000L))
    assertFalse(throttler.shouldEmit(1_200L))
    assertFalse(throttler.shouldEmit(1_499L))
    assertTrue(throttler.shouldEmit(1_500L))
    throttler.reset()
    assertTrue(throttler.shouldEmit(1_510L))
  }

  @Test
  fun udpAdapterLoopbackReceiveSendAndRepeatedRestartWithReuseAddr() {
    val received = CopyOnWriteArrayList<ByteArray>()
    var latch = CountDownLatch(1)

    val receiver = UdpAdapter(
      dispatchToEngine = { it.run() },
      onDatagram = { _, _, bytes ->
        received.add(bytes)
        latch.countDown()
      }
    )
    val sender = UdpAdapter(
      dispatchToEngine = { it.run() },
      onDatagram = { _, _, _ -> }
    )

    try {
      val port = receiver.start(0)
      sender.start(0)
      assertTrue(port > 0)

      val payload = byteArrayOf(0x57, 0x01, 0x02, 0x03, 0x7F, 0x80.toByte())
      assertEquals(UdpSendResult.Ok, sender.send("127.0.0.1", port, payload))
      assertTrue("Timed out waiting for loopback UDP", latch.await(2, TimeUnit.SECONDS))
      assertEquals(1, received.size)
      assertArrayEquals(payload, received[0])

      // Stop and rebind same port 5 times (verifies SO_REUSEADDR + clean thread join)
      receiver.stop()
      for (cycle in 1..5) {
        latch = CountDownLatch(1)
        val reboundPort = receiver.start(port)
        assertEquals(port, reboundPort)
        assertEquals(UdpSendResult.Ok, sender.send("127.0.0.1", port, byteArrayOf(cycle.toByte())))
        assertTrue("Cycle $cycle receive timeout", latch.await(2, TimeUnit.SECONDS))
        receiver.stop()
      }
    } finally {
      receiver.stop()
      sender.stop()
    }
  }

  @Test
  fun tcpLinkManagerLoopbackEnforcesOversizeRecordGarbageCapsAndDeadline() {
    val nowMs = AtomicLong(1_000L)
    val events = CopyOnWriteArrayList<TcpManagerEvent>()
    val policy = TcpLinkPolicy(maxLinks = 16, maxHandshakeLinks = 4, handshakeTimeoutMs = 300L)
    val manager = TcpLinkManager(
      clock = EngineClock { nowMs.get() },
      onEvent = { events.add(it) },
      policy = policy,
      socketReadPollMs = 50
    )

    val port = manager.start(0)
    try {
      // 1. Oversize header -> fatal close
      Socket("127.0.0.1", port).use { s ->
        s.soTimeout = 1_500
        val giant = SessionFrames.buildSessionHeader(SessionFrameType.HS1, 999_999)
        s.getOutputStream().write(giant)
        s.getOutputStream().flush()
        assertEquals(-1, s.getInputStream().read())
      }

      // 2. RECORD frame during HANDSHAKE -> fatal close
      Socket("127.0.0.1", port).use { s ->
        s.soTimeout = 1_500
        val rec = SessionFrames.buildSessionHeader(SessionFrameType.RECORD, SessionConstants.RECORD_BODY_MIN)
        s.getOutputStream().write(rec)
        s.getOutputStream().flush()
        assertEquals(-1, s.getInputStream().read())
      }

      // 3. Random garbage -> fatal close
      Socket("127.0.0.1", port).use { s ->
        s.soTimeout = 1_500
        s.getOutputStream().write(byteArrayOf(0xFF.toByte(), 0x99.toByte(), 0, 0, 0, 5, 1, 2, 3, 4, 5))
        s.getOutputStream().flush()
        assertEquals(-1, s.getInputStream().read())
      }

      // Wait briefly for server reader threads to finish cleanup
      val waitDeadline = System.currentTimeMillis() + 1_500L
      while (manager.statsSnapshot().activeLinks > 0 && System.currentTimeMillis() < waitDeadline) {
        Thread.sleep(20)
      }
      assertEquals(3L, manager.statsSnapshot().closedFatal)

      // 4. 6 simultaneous idle connections -> 4 admitted, 2 rejected, then deadline closes the 4
      val sockets = (1..6).map { Socket("127.0.0.1", port).apply { soTimeout = 1_500 } }
      try {
        val admitWait = System.currentTimeMillis() + 1_500L
        while (
          (manager.statsSnapshot().acceptedTotal < 7L || manager.statsSnapshot().rejectedHandshakeCap < 2L) &&
          System.currentTimeMillis() < admitWait
        ) {
          Thread.sleep(20)
        }
        assertEquals(4, manager.statsSnapshot().handshakeLinks)
        assertTrue(manager.statsSnapshot().rejectedHandshakeCap >= 2L)

        // Advance virtual clock past handshake deadline -> all 4 idle links close with timeout
        nowMs.set(2_000L)
        val closeWait = System.currentTimeMillis() + 1_500L
        while (manager.statsSnapshot().activeLinks > 0 && System.currentTimeMillis() < closeWait) {
          Thread.sleep(20)
        }
        assertEquals(0, manager.statsSnapshot().activeLinks)
        assertEquals(4L, manager.statsSnapshot().closedTimeout)
      } finally {
        sockets.forEach { runCatching { it.close() } }
      }
    } finally {
      manager.stop()
    }
  }

  @Test
  fun keyHygieneRoomKeyBytesNeverAppearInLogsEventsOrErrors() {
    val secretRoomKey = ByteArray(32) { i -> (0xA5 xor (i * 11 + 3)).toByte() }
    val secretKeyHex = ProtocolHelpers.bytesToHex(secretRoomKey)
    val secretHalf1 = secretKeyHex.substring(0, 16)
    val secretHalf2 = secretKeyHex.substring(16, 32)
    val secretHalf3 = secretKeyHex.substring(32, 48)
    val secretHalf4 = secretKeyHex.substring(48, 64)

    val capturedLogsAndEvents = mutableListOf<String>()
    val teamId = ByteArray(32) { 0x11 }
    val peerId = ByteArray(32) { 0x22 }
    val remotePeerId = ByteArray(32) { 0x33 }

    val core = EngineCore(
      udpOut = { ip, port, bytes ->
        capturedLogsAndEvents.add("udp_tx ip=$ip port=$port len=${bytes.size}")
        UdpSendResult.Ok
      },
      clock = { 1_000L },
      random = EngineRandom { n -> ByteArray(n) { (it + 7).toByte() } },
      sink = { ev: EngineSinkEvent ->
        capturedLogsAndEvents.add(ev.toString())
      }
    )

    core.setLocalIdentity(peerId, peerId.copyOfRange(0, 8), FloorPriority.NORMAL, teamId)
    core.setRoomKey(1L, 0, secretRoomKey)
    core.onPeerDiscovered(DiscoveryCodec.build(remotePeerId, teamId, 50005, 50015), "10.0.0.9", 1_000L)
    core.pttDown(1L, nowMs = 1_000L)
    core.sendVoiceFrame(1L, ByteArray(40) { 0x55 }, 1_020L)
    core.pttUp(1L, 1_100L)
    core.emitStatsSnapshot()
    capturedLogsAndEvents.add(core.getStatsSnapshot().toString())
    core.clearKeys()

    assertTrue(capturedLogsAndEvents.isNotEmpty())
    val combined = capturedLogsAndEvents.joinToString("\n").lowercase()
    assertFalse("Full secret key hex leaked!", combined.contains(secretKeyHex))
    assertFalse("Secret key slice 1 leaked!", combined.contains(secretHalf1))
    assertFalse("Secret key slice 2 leaked!", combined.contains(secretHalf2))
    assertFalse("Secret key slice 3 leaked!", combined.contains(secretHalf3))
    assertFalse("Secret key slice 4 leaked!", combined.contains(secretHalf4))
  }
}
