package com.abinath.wifitalkie.wtengine.engine.android.net

import com.abinath.wifitalkie.wtengine.engine.core.net.EngineClock
import com.abinath.wifitalkie.wtengine.engine.core.net.FrameAssembleResult
import com.abinath.wifitalkie.wtengine.engine.core.net.FrameAssembler
import com.abinath.wifitalkie.wtengine.engine.core.net.LinkPhase
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

data class TcpLinkEvent(
  val action: String, // "accepted" | "closed" | "rejected"
  val linkId: String,
  val reason: String? = null
)

/**
 * TCP control-plane server and inbound link manager (Step 5c-2a).
 *
 * - ServerSocket bound with SO_REUSEADDR on the TCP control port.
 * - Enforces TcpLinkPolicy caps (16 total links, 4 concurrent HANDSHAKE links, deadline).
 * - Per-link reader thread feeds FrameAssembler(HANDSHAKE); Fatal closes socket immediately.
 * - Bounded per-link write queue (32 frames) so slow peers never block the engine thread.
 * - Deterministic, idempotent stop(): closes ServerSocket and all client sockets, joins threads.
 */
class TcpLinkManager(
  private val clock: EngineClock,
  private val onLinkEvent: (TcpLinkEvent) -> Unit,
  val policy: TcpLinkPolicy = TcpLinkPolicy(),
  private val socketReadPollMs: Int = DEFAULT_READ_POLL_MS
) {
  companion object {
    const val DEFAULT_READ_POLL_MS: Int = 500
    const val READ_BUFFER_BYTES: Int = 4_096
    const val WRITE_QUEUE_CAPACITY: Int = 32
    const val THREAD_JOIN_TIMEOUT_MS: Long = 1_500L
    const val ACCEPT_THREAD_NAME: String = "wt-tcp-accept"
  }

  private class ActiveLink(
    val linkId: String,
    val socket: Socket,
    val writeQueue: ArrayBlockingQueue<ByteArray> = ArrayBlockingQueue(WRITE_QUEUE_CAPACITY),
    @Volatile var readerThread: Thread? = null
  )

  private val guard = Any()
  private val running = AtomicBoolean(false)

  @Volatile
  private var serverSocket: ServerSocket? = null
  private var acceptThread: Thread? = null

  @Volatile
  private var boundPort: Int = 0

  private val activeLinks = ConcurrentHashMap<String, ActiveLink>()

  fun localPort(): Int = boundPort

  fun isRunning(): Boolean = running.get()

  fun statsSnapshot(): TcpStatsSnapshot = policy.snapshot()

  fun start(port: Int): Int = synchronized(guard) {
    if (running.get()) {
      return@synchronized boundPort
    }

    val server = ServerSocket()
    try {
      server.reuseAddress = true
      server.bind(InetSocketAddress(port))
    } catch (t: Throwable) {
      runCatching { server.close() }
      throw t
    }

    serverSocket = server
    boundPort = server.localPort
    running.set(true)

    val thread = Thread(
      { runAcceptLoop(server) },
      ACCEPT_THREAD_NAME
    ).apply {
      isDaemon = true
      start()
    }
    acceptThread = thread
    boundPort
  }

  /**
   * Non-blocking enqueue onto a link's bounded write queue (ready for 5c-2b handshake relay).
   * Returns false if link missing or queue full (slow peer cannot block engine thread).
   */
  fun enqueueWrite(linkId: String, frame: ByteArray): Boolean {
    val link = activeLinks[linkId] ?: return false
    return link.writeQueue.offer(frame.copyOf())
  }

  fun closeLink(linkId: String, reason: String = "CLOSED") {
    val link = activeLinks.remove(linkId) ?: return
    runCatching { link.socket.close() }
    val removed = policy.removeLink(linkId)
    if (removed) {
      safeEmit(TcpLinkEvent(action = "closed", linkId = linkId, reason = reason))
    }
  }

  fun stop() {
    val acceptToJoin: Thread?
    val serverToClose: ServerSocket?
    val linksSnapshot: List<ActiveLink>
    synchronized(guard) {
      running.set(false)
      serverToClose = serverSocket
      serverSocket = null
      boundPort = 0
      acceptToJoin = acceptThread
      acceptThread = null
      linksSnapshot = activeLinks.values.toList()
      activeLinks.clear()
      policy.clearActive()
    }

    runCatching { serverToClose?.close() }
    for (link in linksSnapshot) {
      runCatching { link.socket.close() }
    }

    if (acceptToJoin != null && acceptToJoin !== Thread.currentThread()) {
      acceptToJoin.interrupt()
      runCatching { acceptToJoin.join(THREAD_JOIN_TIMEOUT_MS) }
    }
    for (link in linksSnapshot) {
      val reader = link.readerThread
      if (reader != null && reader !== Thread.currentThread()) {
        reader.interrupt()
        runCatching { reader.join(THREAD_JOIN_TIMEOUT_MS) }
      }
    }
  }

  private fun runAcceptLoop(server: ServerSocket) {
    while (running.get() && !server.isClosed) {
      val client = try {
        server.accept()
      } catch (_: Throwable) {
        if (!running.get() || server.isClosed) {
          break
        }
        continue
      }

      if (!running.get()) {
        runCatching { client.close() }
        break
      }

      when (val admit = policy.tryAdmitInbound(clock.nowMs())) {
        is TcpAdmitResult.Rejected -> {
          runCatching { client.close() }
          safeEmit(TcpLinkEvent(action = "rejected", linkId = "none", reason = admit.reason))
        }
        is TcpAdmitResult.Admitted -> {
          val linkId = admit.slot.linkId
          val active = ActiveLink(linkId = linkId, socket = client)
          activeLinks[linkId] = active
          safeEmit(TcpLinkEvent(action = "accepted", linkId = linkId))

          val reader = Thread(
            { runReaderLoop(active) },
            "wt-tcp-rx-$linkId"
          ).apply {
            isDaemon = true
          }
          active.readerThread = reader
          reader.start()
        }
      }
    }
  }

  private fun runReaderLoop(link: ActiveLink) {
    val assembler = FrameAssembler(LinkPhase.HANDSHAKE)
    val buf = ByteArray(READ_BUFFER_BYTES)
    var closeReason = "EOF"
    var closedFatal = false
    var closedTimeout = false

    try {
      link.socket.soTimeout = socketReadPollMs
      val input = link.socket.getInputStream()

      while (running.get() && !link.socket.isClosed) {
        val read = try {
          input.read(buf)
        } catch (_: SocketTimeoutException) {
          if (policy.isHandshakeExpired(link.linkId, clock.nowMs())) {
            closeReason = TcpLinkPolicy.REASON_HANDSHAKE_TIMEOUT
            closedTimeout = true
            break
          }
          continue
        }

        if (read < 0) {
          closeReason = "EOF"
          break
        }
        if (read == 0) {
          continue
        }

        when (val res = assembler.push(buf, 0, read)) {
          is FrameAssembleResult.Fatal -> {
            closeReason = res.reason.name
            closedFatal = true
            break
          }
          is FrameAssembleResult.Frames -> {
            if (res.frames.isNotEmpty()) {
              policy.recordFramesAssembled(res.frames.size)
            }
            if (policy.isHandshakeExpired(link.linkId, clock.nowMs())) {
              closeReason = TcpLinkPolicy.REASON_HANDSHAKE_TIMEOUT
              closedTimeout = true
              break
            }
          }
        }
      }
    } catch (_: Throwable) {
      closeReason = if (running.get()) "IO_ERROR" else "STOPPED"
    } finally {
      runCatching { link.socket.close() }
      activeLinks.remove(link.linkId)
      val removed = policy.removeLink(link.linkId, fatal = closedFatal, timeout = closedTimeout)
      if (removed) {
        safeEmit(TcpLinkEvent(action = "closed", linkId = link.linkId, reason = closeReason))
      }
    }
  }

  private fun safeEmit(event: TcpLinkEvent) {
    runCatching { onLinkEvent(event) }
  }
}
