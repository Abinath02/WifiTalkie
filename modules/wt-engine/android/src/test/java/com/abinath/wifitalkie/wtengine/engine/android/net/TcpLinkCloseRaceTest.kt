package com.abinath.wifitalkie.wtengine.engine.android.net

import com.abinath.wifitalkie.wtengine.engine.core.net.EngineClock
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolHelpers
import com.abinath.wifitalkie.wtengine.engine.core.session.SealResult
import com.abinath.wifitalkie.wtengine.engine.core.session.SecureChannel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/** Two threads closing the same link at once: the first reason wins and nothing throws. */
class TcpLinkCloseRaceTest {
  private val kC2S = ByteArray(32) { i -> (0x10 + i).toByte() }
  private val kS2C = ByteArray(32) { i -> (0x90 + i).toByte() }

  private fun peerId(seed: Int): String =
    ProtocolHelpers.bytesToHex(ByteArray(32) { i -> (seed * 31 + i).toByte() })

  private fun await(what: String, predicate: () -> Boolean) {
    val deadline = System.currentTimeMillis() + 5_000L
    while (!predicate() && System.currentTimeMillis() < deadline) Thread.sleep(1)
    assertTrue("Timed out: $what", predicate())
  }

  private class Rig {
    val opened = CopyOnWriteArrayList<String>()
    val closed = ConcurrentHashMap<String, CopyOnWriteArrayList<TcpManagerEvent.LinkClosed>>()
    val events = CopyOnWriteArrayList<TcpManagerEvent>()
    val manager = TcpLinkManager(
      clock = EngineClock { 1_000L },
      onEvent = { ev ->
        events.add(ev)
        if (ev is TcpManagerEvent.LinkOpened) opened.add(ev.linkId)
        if (ev is TcpManagerEvent.LinkClosed) {
          closed.computeIfAbsent(ev.linkId) { CopyOnWriteArrayList() }.add(ev)
        }
      },
      policy = TcpLinkPolicy(maxLinks = 256, maxHandshakeLinks = 256),
      socketReadPollMs = 50
    )
    val port = manager.start(0)
  }

  /** Keeps the policy lock busy, so a thread that is between two closing steps often has to wait. */
  private fun <T> withBusyPolicy(rig: Rig, body: () -> T): T {
    val run = AtomicBoolean(true)
    val threads = List(4) { thread(isDaemon = true) { while (run.get()) rig.manager.statsSnapshot() } }
    try {
      return body()
    } finally {
      run.set(false)
      threads.forEach { it.join() }
    }
  }

  private fun openEstablished(rig: Rig, count: Int, samePeer: Boolean = false): List<Pair<String, Socket>> =
    (0 until count).map { i ->
      val before = rig.opened.size
      val sock = Socket("127.0.0.1", rig.port)
      await("link opened") { rig.opened.size == before + 1 }
      val id = rig.opened.last()
      assertEquals(
        TcpLinkActionResult.Ok,
        rig.manager.setSessionKeys(id, "responder", kS2C, kC2S, peerId(if (samePeer) 1 else i))
      )
      id to sock
    }

  @Test
  fun closedLinksReportTheReasonTheyWereClosedWith() {
    val rig = Rig()
    try {
      val wrong = mutableListOf<String>()
      repeat(20) {
        val links = openEstablished(rig, 32)
        withBusyPolicy(rig) {
          rig.manager.closeAllLinks("NETWORK_CHANGED")
          await("all closed") { links.all { rig.closed.containsKey(it.first) } }
        }
        Thread.sleep(20)
        for ((id, sock) in links) {
          val reasons = rig.closed[id]!!.map { it.reason }
          if (reasons != listOf("NETWORK_CHANGED")) wrong.add("$id $reasons")
          sock.close()
        }
      }
      assertEquals("${wrong.size} of 640 links", emptyList<String>(), wrong)
    } finally {
      rig.manager.stop()
    }
  }

  @Test
  fun replacedLinkIsReportedAsReplacedBeforeItsSuccessorIsAnnounced() {
    val rig = Rig()
    try {
      withBusyPolicy(rig) {
        val links = openEstablished(rig, 300, samePeer = true)
        for ((index, link) in links.dropLast(1).withIndex()) {
          val closed = rig.closed[link.first].orEmpty()
          assertEquals(listOf(TcpLinkPolicy.REASON_REPLACED_BY_NEWER_LINK), closed.map { it.reason })
          val next = links[index + 1].first
          val announced = rig.events.indexOfFirst { it is TcpManagerEvent.LinkEstablished && it.linkId == next }
          assertTrue("closed before $next is announced", rig.events.indexOf(closed[0]) < announced)
        }
        links.forEach { it.second.close() }
      }
    } finally {
      rig.manager.stop()
    }
  }

  @Test
  fun closeCountersMatchTheReportedReasons() {
    val rig = Rig()
    try {
      withBusyPolicy(rig) {
        repeat(300) {
          val (id, sock) = openEstablished(rig, 1).single()
          val bad = (SecureChannel(sendKey = kC2S, recvKey = kS2C).seal(byteArrayOf(1)) as SealResult.Ok).frames[0]
          bad[bad.size - 1] = (bad[bad.size - 1].toInt() xor 1).toByte()
          sock.getOutputStream().write(bad)
          // Spread the closing call over the time the reader needs to reject the record.
          val until = System.nanoTime() + (it % 60) * 5_000L
          while (System.nanoTime() < until) Thread.onSpinWait()
          rig.manager.closeLink(id, "USER_DISCONNECT")
          await("closed") { rig.closed.containsKey(id) }
          await("removed") { rig.manager.statsSnapshot().activeLinks == 0 }
          sock.close()
        }
      }
      Thread.sleep(50)
      val all = rig.closed.values.flatten()
      assertEquals("one event per link", 300, all.size)
      val fatal = all.count { it.reason == TcpLinkManager.REASON_RECORD_FATAL }
      assertEquals(fatal.toLong(), rig.manager.statsSnapshot().closedFatal)
    } finally {
      rig.manager.stop()
    }
  }

  /** The peer hangs up and, at nearly the same moment, this side runs `action` on its only link. */
  private fun raceWithPeerHangup(rounds: Int, action: (Rig) -> Unit) {
    val errors = mutableListOf<Throwable>()
    repeat(rounds) { round ->
      val rig = Rig()
      val (_, sock) = openEstablished(rig, 1).single()
      sock.close()
      val until = System.nanoTime() + (round % 50) * 4_000L
      while (System.nanoTime() < until) Thread.onSpinWait()
      runCatching { action(rig) }.onFailure { errors.add(it) }
      runCatching { rig.manager.stop() }.onFailure { errors.add(it) }
    }
    val first = errors.firstOrNull()?.stackTraceToString()?.lines()?.take(8)?.joinToString(" ")
    assertEquals("threw in ${errors.size} of $rounds rounds: $first", 0, errors.size)
  }

  @Test
  fun closingAllLinksDoesNotThrowWhenTheOnlyLinkEndsAtTheSameTime() {
    raceWithPeerHangup(1_000) { it.manager.closeAllLinks("NETWORK_CHANGED") }
  }

  @Test
  fun stoppingDoesNotThrowAndFreesThePortWhenTheOnlyLinkEndsAtTheSameTime() {
    raceWithPeerHangup(1_000) { rig ->
      rig.manager.stop()
      ServerSocket(rig.port).close()
    }
  }
}
