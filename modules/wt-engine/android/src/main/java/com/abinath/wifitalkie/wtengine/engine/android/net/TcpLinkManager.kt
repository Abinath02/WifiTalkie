package com.abinath.wifitalkie.wtengine.engine.android.net

import com.abinath.wifitalkie.wtengine.engine.core.net.EngineClock
import com.abinath.wifitalkie.wtengine.engine.core.net.FrameAssembleResult
import com.abinath.wifitalkie.wtengine.engine.core.net.FrameAssembler
import com.abinath.wifitalkie.wtengine.engine.core.net.LinkPhase
import com.abinath.wifitalkie.wtengine.engine.core.net.SingleFrameStepResult
import com.abinath.wifitalkie.wtengine.engine.core.session.OpenResult
import com.abinath.wifitalkie.wtengine.engine.core.session.SealResult
import com.abinath.wifitalkie.wtengine.engine.core.session.SecureChannel
import com.abinath.wifitalkie.wtengine.engine.core.session.SessionConstants
import com.abinath.wifitalkie.wtengine.engine.core.session.SessionFrameType
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

sealed class TcpManagerEvent {
  data class LinkOpened(
    val linkId: String,
    val role: String,
    val claimedPeerIdHex: String?
  ) : TcpManagerEvent()

  data class HandshakeFrame(
    val linkId: String,
    val frame: ByteArray
  ) : TcpManagerEvent()

  data class LinkEstablished(
    val linkId: String,
    val peerIdHex: String?
  ) : TcpManagerEvent()

  data class MessageReceived(
    val linkId: String,
    val message: ByteArray
  ) : TcpManagerEvent()

  data class LinkClosed(
    val linkId: String,
    val reason: String,
    val peerIdHex: String?,
    val wasEstablished: Boolean
  ) : TcpManagerEvent()

  data class LinkRejected(
    val reason: String
  ) : TcpManagerEvent()
}

sealed class TcpLinkActionResult {
  data object Ok : TcpLinkActionResult()
  data class Err(val reason: String) : TcpLinkActionResult()
}

sealed class TcpConnectResult {
  data class Ok(val linkId: String) : TcpConnectResult()
  data class Err(val reason: String) : TcpConnectResult()
}

/**
 * TCP control-plane server and outbound/inbound link manager (Step 5c-2b).
 *
 * Lifecycle per link: CONNECTING -> HANDSHAKE -> ESTABLISHED -> CLOSED.
 * - HANDSHAKE: FrameAssembler(HANDSHAKE) relays HS1/HS2/HS3 frames byte-exact to/from JS.
 *   Responder pauses socket reads after HS3 until JS installs session keys (eliminating HS3+RECORD race).
 * - ESTABLISHED: SecureChannel(sendKey, recvKey) + FrameAssembler(ESTABLISHED, type 19 only).
 *   Inner 1-byte framing tag inside SecureChannel: 0x00 = native keepalive (24 B wire),
 *   0x01 || payload = application message (0..4,096 B, preserving 0-byte app messages).
 * - Enforces 16 total links, 4 concurrent HANDSHAKE/CONNECTING links, 5s connect timeout,
 *   10s handshake deadline, 1 established link per authenticated peer (keeps existing, closes newer),
 *   one encrypted ping after 60s without hearing the peer (what this side sends does not count,
 *   ADR-056), and deterministic cleanup on every stop path.
 */
class TcpLinkManager(
  private val clock: EngineClock,
  private val onEvent: (TcpManagerEvent) -> Unit,
  val policy: TcpLinkPolicy = TcpLinkPolicy(),
  private val socketReadPollMs: Int = DEFAULT_READ_POLL_MS,
  private val connectTimeoutMs: Int = DEFAULT_CONNECT_TIMEOUT_MS,
  private val keepaliveIdleMs: Long = DEFAULT_KEEPALIVE_IDLE_MS
) {
  companion object {
    const val DEFAULT_READ_POLL_MS: Int = 500
    const val DEFAULT_CONNECT_TIMEOUT_MS: Int = 5_000
    const val DEFAULT_KEEPALIVE_IDLE_MS: Long = 60_000L
    const val KEEPALIVE_MAX_MISSED: Int = 2
    /** One SecureChannel message is <= 65,536 B; 1 B is the inner tag, so apps get 65,535 B. */
    const val MAX_APP_MESSAGE_BYTES: Int = SessionConstants.MAX_SESSION_MESSAGE_SIZE - 1
    const val READ_BUFFER_BYTES: Int = 8_192
    const val WRITE_QUEUE_CAPACITY: Int = 64
    const val THREAD_JOIN_TIMEOUT_MS: Long = 1_500L
    const val ACCEPT_THREAD_NAME: String = "wt-tcp-accept"

    const val REASON_RECORD_FATAL: String = "RECORD_FATAL"
    const val REASON_CONNECT_FAILED: String = "CONNECT_FAILED"
    const val REASON_KEEPALIVE_TIMEOUT: String = "KEEPALIVE_TIMEOUT"
    const val REASON_WRITE_QUEUE_FULL: String = "WRITE_QUEUE_FULL"
    const val REASON_INVALID_FRAME: String = "INVALID_FRAME"
    const val REASON_INVALID_KEYS: String = "INVALID_KEYS"
    const val REASON_INVALID_ROLE: String = "INVALID_ROLE"
    const val REASON_MESSAGE_TOO_LARGE: String = "MESSAGE_TOO_LARGE"
    const val REASON_CHANNEL_CLOSED: String = "CHANNEL_CLOSED"
    const val REASON_ENGINE_NOT_RUNNING: String = "ENGINE_NOT_RUNNING"

    private const val INNER_TAG_KEEPALIVE_PING: Byte = 0x00
    private const val INNER_TAG_APP_MESSAGE: Byte = 0x01
    private const val INNER_TAG_KEEPALIVE_PONG: Byte = 0x02
    private val WRITE_STOP_SENTINEL = ByteArray(0)
  }

  private class ActiveLink(
    val linkId: String,
    val role: String,
    val claimedPeerIdHex: String?,
    val socket: Socket,
    val writeQueue: ArrayBlockingQueue<ByteArray> = ArrayBlockingQueue(WRITE_QUEUE_CAPACITY)
  ) {
    val phaseMonitor = Object()
    val sendLock = Any()

    @Volatile var established: Boolean = false
    @Volatile var authenticatedPeerIdHex: String? = null
    @Volatile var channel: SecureChannel? = null
    @Volatile var closed: Boolean = false
    @Volatile var lastRxMs: Long = 0L
    @Volatile var lastPingMs: Long = 0L
    @Volatile var readerThread: Thread? = null
    @Volatile var writerThread: Thread? = null
    val closeLock = Any()
    /** Set once by the first closer, under [closeLock]. */
    var closeClaimed: Boolean = false

    fun wakePhaseWaiter() {
      synchronized(phaseMonitor) {
        phaseMonitor.notifyAll()
      }
    }

    fun closeResources() {
      closed = true
      val ch = channel
      channel = null
      runCatching { ch?.close() }
      wakePhaseWaiter()
      writeQueue.clear()
      writeQueue.offer(WRITE_STOP_SENTINEL)
      runCatching { socket.close() }
    }
  }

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
   * Opens an outbound TCP link to `(ip, port)` for `claimedPeerIdHex`.
   * Connection runs asynchronously on the link's own thread (bound via `bindSocket` when provided).
   */
  fun connectLink(
    ip: String,
    port: Int,
    claimedPeerIdHex: String,
    bindSocket: (Socket) -> Unit = {}
  ): TcpConnectResult {
    if (!running.get()) {
      return TcpConnectResult.Err(REASON_ENGINE_NOT_RUNNING)
    }
    if (ip.isBlank() || port !in 1..65535) {
      return TcpConnectResult.Err(REASON_CONNECT_FAILED)
    }
    val admit = policy.tryAdmitOutbound(clock.nowMs(), claimedPeerIdHex)
    if (admit is TcpAdmitResult.Rejected) {
      safeEmit(TcpManagerEvent.LinkRejected(admit.reason))
      return TcpConnectResult.Err(admit.reason)
    }
    val linkId = (admit as TcpAdmitResult.Admitted).slot.linkId
    val socket = Socket()
    val link = ActiveLink(
      linkId = linkId,
      role = "initiator",
      claimedPeerIdHex = claimedPeerIdHex,
      socket = socket
    )
    activeLinks[linkId] = link

    val reader = Thread(
      { runOutboundConnectAndRead(link, ip, port, bindSocket) },
      "wt-tcp-rx-$linkId"
    ).apply {
      isDaemon = true
    }
    link.readerThread = reader
    reader.start()

    return TcpConnectResult.Ok(linkId)
  }

  /**
   * Sends a raw handshake frame (HS1/HS2/HS3, types 16..18) onto the link's bounded write queue.
   */
  fun sendHandshakeFrame(linkId: String, frame: ByteArray): TcpLinkActionResult {
    val link = activeLinks[linkId] ?: return TcpLinkActionResult.Err(TcpLinkPolicy.REASON_LINK_NOT_FOUND)
    if (link.closed || link.established) {
      return TcpLinkActionResult.Err(TcpLinkPolicy.REASON_INVALID_PHASE)
    }
    if (frame.size < SessionConstants.SESSION_FRAME_HEADER_SIZE) {
      return TcpLinkActionResult.Err(REASON_INVALID_FRAME)
    }
    val frameType = frame[0].toInt() and 0xFF
    val frameVersion = frame[1].toInt() and 0xFF
    if (
      frameVersion != SessionConstants.SESSION_FRAME_VERSION ||
      (frameType != SessionFrameType.HS1 && frameType != SessionFrameType.HS2 && frameType != SessionFrameType.HS3)
    ) {
      return TcpLinkActionResult.Err(REASON_INVALID_FRAME)
    }
    val slot = policy.getSlot(linkId)
    if (slot == null || slot.state != TcpLinkState.HANDSHAKE) {
      return TcpLinkActionResult.Err(TcpLinkPolicy.REASON_INVALID_PHASE)
    }
    val queued = link.writeQueue.offer(frame.copyOf())
    if (!queued) {
      return TcpLinkActionResult.Err(REASON_WRITE_QUEUE_FULL)
    }
    return TcpLinkActionResult.Ok
  }

  /**
   * Installs 32-byte session keys ONCE while in HANDSHAKE and transitions the link to ESTABLISHED.
   * Caller-supplied key arrays are copied into SecureChannel and never logged or emitted.
   */
  fun setSessionKeys(
    linkId: String,
    role: String,
    sendKey: ByteArray,
    recvKey: ByteArray,
    peerIdHex: String? = null
  ): TcpLinkActionResult {
    if (role != "initiator" && role != "responder") {
      return TcpLinkActionResult.Err(REASON_INVALID_ROLE)
    }
    if (sendKey.size != 32 || recvKey.size != 32) {
      return TcpLinkActionResult.Err(REASON_INVALID_KEYS)
    }
    val link = activeLinks[linkId] ?: return TcpLinkActionResult.Err(TcpLinkPolicy.REASON_LINK_NOT_FOUND)
    if (link.closed || link.established || link.channel != null) {
      return TcpLinkActionResult.Err(TcpLinkPolicy.REASON_INVALID_PHASE)
    }
    if (link.role != role) {
      return TcpLinkActionResult.Err(REASON_INVALID_ROLE)
    }

    val resolvedPeerId = peerIdHex ?: link.claimedPeerIdHex
    when (val res = policy.markEstablishedForPeer(linkId, resolvedPeerId)) {
      is TcpEstablishResult.Invalid -> {
        return TcpLinkActionResult.Err(res.reason)
      }
      is TcpEstablishResult.Duplicate -> {
        // Newest link wins (ADR-027). Only the lower peerId initiates, and it opens a new link
        // only when it has no live link of its own, so a second authenticated link for the same
        // peer means the peer considers the old one dead (e.g. after its Wi-Fi toggled). Keeping
        // the old socket made recovery wait for the 60-120 s keepalive; replacing it is instant.
        val existing = activeLinks[res.existingLinkId]
        if (existing != null) {
          closeLinkInternal(existing, TcpLinkPolicy.REASON_REPLACED_BY_NEWER_LINK, fatal = false, timeout = false)
        } else {
          policy.removeLink(res.existingLinkId, fatal = false, timeout = false)
        }
        if (policy.markEstablishedForPeer(linkId, resolvedPeerId) != TcpEstablishResult.Ok) {
          // Lost a race with yet another link for this peer: keep that one, close this one.
          closeLinkInternal(link, TcpLinkPolicy.REASON_DUPLICATE_LINK, fatal = false, timeout = false)
          return TcpLinkActionResult.Err(TcpLinkPolicy.REASON_DUPLICATE_LINK)
        }
        return installEstablished(link, linkId, sendKey, recvKey, resolvedPeerId)
      }
      is TcpEstablishResult.Ok -> {
        return installEstablished(link, linkId, sendKey, recvKey, resolvedPeerId)
      }
    }
  }

  private fun installEstablished(
    link: ActiveLink,
    linkId: String,
    sendKey: ByteArray,
    recvKey: ByteArray,
    resolvedPeerId: String?
  ): TcpLinkActionResult {
    val ch = SecureChannel(sendKey = sendKey, recvKey = recvKey)
    val now = clock.nowMs()
    synchronized(link.phaseMonitor) {
      if (link.closed) {
        ch.close()
        return TcpLinkActionResult.Err(REASON_CHANNEL_CLOSED)
      }
      link.channel = ch
      link.authenticatedPeerIdHex = resolvedPeerId
      link.lastRxMs = now
      link.established = true
      link.phaseMonitor.notifyAll()
    }
    safeEmit(TcpManagerEvent.LinkEstablished(linkId = linkId, peerIdHex = resolvedPeerId))
    return TcpLinkActionResult.Ok
  }

  private fun recordFragmentCount(plainSize: Int): Int =
    if (plainSize == 0) 1 else (plainSize + SessionConstants.MAX_RECORD_CHUNK - 1) / SessionConstants.MAX_RECORD_CHUNK

  /**
   * Seals an application message (0..65,535 B) via SecureChannel and enqueues 1..4 RECORD frames.
   * All fragments are admitted atomically: either every fragment is queued or none is sealed.
   */
  fun sendMessage(linkId: String, message: ByteArray): TcpLinkActionResult {
    val link = activeLinks[linkId] ?: return TcpLinkActionResult.Err(TcpLinkPolicy.REASON_LINK_NOT_FOUND)
    if (link.closed || !link.established) {
      return TcpLinkActionResult.Err(TcpLinkPolicy.REASON_INVALID_PHASE)
    }
    if (message.size > MAX_APP_MESSAGE_BYTES) {
      return TcpLinkActionResult.Err(REASON_MESSAGE_TOO_LARGE)
    }
    val ch = link.channel ?: return TcpLinkActionResult.Err(REASON_CHANNEL_CLOSED)

    val framed = ByteArray(1 + message.size)
    framed[0] = INNER_TAG_APP_MESSAGE
    message.copyInto(framed, destinationOffset = 1)

    return synchronized(link.sendLock) {
      try {
        if (link.closed || !link.established) {
          return@synchronized TcpLinkActionResult.Err(TcpLinkPolicy.REASON_INVALID_PHASE)
        }
        val activeCh = link.channel ?: return@synchronized TcpLinkActionResult.Err(REASON_CHANNEL_CLOSED)
        // Check queue capacity for EVERY fragment BEFORE sealing, so a full queue never consumes a
        // SecureChannel counter and never drops a middle fragment (which would desync the peer).
        val fragments = recordFragmentCount(framed.size)
        if (link.writeQueue.remainingCapacity() < fragments) {
          return@synchronized TcpLinkActionResult.Err(REASON_WRITE_QUEUE_FULL)
        }
        when (val sealed = activeCh.seal(framed)) {
          is SealResult.Err -> {
            if (sealed.reason.name == "COUNTER_LIMIT" || sealed.reason.name == "CHANNEL_CLOSED") {
              closeLinkInternal(link, REASON_RECORD_FATAL, fatal = true, timeout = false)
            }
            TcpLinkActionResult.Err(sealed.reason.name)
          }
          is SealResult.Ok -> {
            for (recFrame in sealed.frames) {
              link.writeQueue.offer(recFrame)
            }
            policy.recordMessageSent()
            TcpLinkActionResult.Ok
          }
        }
      } finally {
        framed.fill(0)
      }
    }
  }

  /**
   * Enqueues one 24-byte encrypted keepalive probe on an established link for `peerIdHex` (best-effort).
   */
  fun probePeerLink(peerIdHex: String): Boolean {
    val linkId = policy.findEstablishedLinkIdForPeer(peerIdHex) ?: return false
    return probeLink(linkId)
  }

  fun probeLink(linkId: String): Boolean {
    val link = activeLinks[linkId] ?: return false
    if (link.closed || !link.established) {
      return false
    }
    return sendKeepaliveInternal(link)
  }

  fun closeLink(linkId: String, reason: String = "CLOSED") {
    val link = activeLinks[linkId] ?: return
    closeLinkInternal(link, reason, fatal = false, timeout = false)
  }

  /**
   * Not `values.toList()`: for a size of 1 Kotlin takes `iterator().next()`, which throws when that
   * link is removed in between.
   */
  private fun snapshotLinks(): List<ActiveLink> = ArrayList(activeLinks.values)

  fun closeAllLinks(reason: String) {
    val snapshot = snapshotLinks()
    for (link in snapshot) {
      closeLinkInternal(link, reason, fatal = false, timeout = false)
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
      linksSnapshot = snapshotLinks()
      activeLinks.clear()
      policy.clearActive()
    }

    runCatching { serverToClose?.close() }
    for (link in linksSnapshot) {
      link.closeResources()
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
      val writer = link.writerThread
      if (writer != null && writer !== Thread.currentThread()) {
        writer.interrupt()
        runCatching { writer.join(THREAD_JOIN_TIMEOUT_MS) }
      }
    }
  }

  private fun sendKeepaliveInternal(link: ActiveLink, tag: Byte = INNER_TAG_KEEPALIVE_PING): Boolean {
    return synchronized(link.sendLock) {
      if (link.closed || !link.established) return@synchronized false
      val ch = link.channel ?: return@synchronized false
      if (link.writeQueue.remainingCapacity() < 1) return@synchronized false
      val payload = byteArrayOf(tag)
      val sealed = ch.seal(payload)
      if (sealed is SealResult.Ok) {
        for (f in sealed.frames) {
          link.writeQueue.offer(f)
        }
        if (tag == INNER_TAG_KEEPALIVE_PING) link.lastPingMs = clock.nowMs()
        true
      } else {
        false
      }
    }
  }

  private fun startWriterThread(link: ActiveLink) {
    val writer = Thread(
      { runWriterLoop(link) },
      "wt-tcp-tx-${link.linkId}"
    ).apply {
      isDaemon = true
    }
    link.writerThread = writer
    writer.start()
  }

  private fun runWriterLoop(link: ActiveLink) {
    try {
      val out = link.socket.getOutputStream()
      while (running.get() && !link.closed && !link.socket.isClosed) {
        val frame = try {
          link.writeQueue.poll(250, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
          break
        }
        if (frame == null) {
          continue
        }
        if (frame === WRITE_STOP_SENTINEL) {
          break
        }
        out.write(frame)
        out.flush()
      }
    } catch (_: Throwable) {
      if (running.get() && !link.closed) {
        closeLinkInternal(link, "IO_ERROR", fatal = false, timeout = false)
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
          safeEmit(TcpManagerEvent.LinkRejected(admit.reason))
        }
        is TcpAdmitResult.Admitted -> {
          runCatching {
            client.tcpNoDelay = true
            client.keepAlive = true
          }
          val linkId = admit.slot.linkId
          val active = ActiveLink(
            linkId = linkId,
            role = "responder",
            claimedPeerIdHex = null,
            socket = client
          )
          activeLinks[linkId] = active
          startWriterThread(active)
          safeEmit(
            TcpManagerEvent.LinkOpened(
              linkId = linkId,
              role = "responder",
              claimedPeerIdHex = null
            )
          )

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

  private fun runOutboundConnectAndRead(
    link: ActiveLink,
    ip: String,
    port: Int,
    bindSocket: (Socket) -> Unit
  ) {
    try {
      runCatching { bindSocket(link.socket) }
      link.socket.connect(InetSocketAddress(ip, port), connectTimeoutMs)
      if (!running.get() || link.closed) {
        closeLinkInternal(link, if (running.get()) "CLOSED" else "STOPPED", fatal = false, timeout = false)
        return
      }
      runCatching {
        link.socket.tcpNoDelay = true
        link.socket.keepAlive = true
      }
      if (!policy.markConnected(link.linkId, clock.nowMs())) {
        closeLinkInternal(link, "CLOSED", fatal = false, timeout = false)
        return
      }
      startWriterThread(link)
      safeEmit(
        TcpManagerEvent.LinkOpened(
          linkId = link.linkId,
          role = "initiator",
          claimedPeerIdHex = link.claimedPeerIdHex
        )
      )
      runReaderLoop(link)
    } catch (_: Throwable) {
      closeLinkInternal(link, REASON_CONNECT_FAILED, fatal = false, timeout = false)
    }
  }

  private fun runReaderLoop(link: ActiveLink) {
    val assembler = FrameAssembler(LinkPhase.HANDSHAKE)
    val buf = ByteArray(READ_BUFFER_BYTES)
    var closeReason = "EOF"
    var closedFatal = false
    var closedTimeout = false
    var switchedToEstablished = false

    try {
      link.socket.soTimeout = socketReadPollMs
      val input = link.socket.getInputStream()

      while (running.get() && !link.closed && !link.socket.isClosed) {
        // Check if JS promoted this link to ESTABLISHED while idle between reads
        if (!switchedToEstablished && link.established) {
          assembler.transitionToEstablished()
          link.socket.soTimeout = keepaliveIdleMs.coerceIn(50L, 60_000L).toInt()
          switchedToEstablished = true
        }

        val read = try {
          input.read(buf)
        } catch (_: SocketTimeoutException) {
          if (link.closed) {
            closeReason = "CLOSED"
            break
          }
          if (!switchedToEstablished && link.established) {
            assembler.transitionToEstablished()
            link.socket.soTimeout = keepaliveIdleMs.coerceIn(50L, 60_000L).toInt()
            switchedToEstablished = true
            continue
          }
          if (!switchedToEstablished) {
            if (policy.isHandshakeExpired(link.linkId, clock.nowMs())) {
              closeReason = TcpLinkPolicy.REASON_HANDSHAKE_TIMEOUT
              closedTimeout = true
              break
            }
          } else {
            val now = clock.nowMs()
            if (now - link.lastRxMs >= keepaliveIdleMs * KEEPALIVE_MAX_MISSED) {
              closeReason = REASON_KEEPALIVE_TIMEOUT
              closedTimeout = true
              break
            }
            if (now - maxOf(link.lastRxMs, link.lastPingMs) >= keepaliveIdleMs) {
              sendKeepaliveInternal(link)
            }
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

        var cursor = 0
        var shouldBreak = false
        while (cursor < read && !link.closed) {
          if (!switchedToEstablished && link.established) {
            assembler.transitionToEstablished()
            link.socket.soTimeout = keepaliveIdleMs.coerceIn(50L, 60_000L).toInt()
            switchedToEstablished = true
          }

          if (!switchedToEstablished) {
            when (val step = assembler.pushSingleFrame(buf, cursor, read - cursor)) {
              is SingleFrameStepResult.Fatal -> {
                closeReason = step.reason.name
                closedFatal = true
                shouldBreak = true
                break
              }
              is SingleFrameStepResult.Ok -> {
                cursor += step.consumed
                val frame = step.frame
                if (frame != null) {
                  policy.recordFramesAssembled(1)
                  safeEmit(TcpManagerEvent.HandshakeFrame(linkId = link.linkId, frame = frame))
                  val frameType = frame[0].toInt() and 0xFF
                  // Responder pauses after HS3 until JS installs session keys or deadline expires
                  if (link.role == "responder" && frameType == SessionFrameType.HS3) {
                    val outcome = awaitEstablishedOrDeadline(link)
                    if (outcome == WaitOutcome.ESTABLISHED) {
                      assembler.transitionToEstablished()
                      link.socket.soTimeout = keepaliveIdleMs.coerceIn(50L, 60_000L).toInt()
                      switchedToEstablished = true
                    } else if (outcome == WaitOutcome.TIMEOUT) {
                      closeReason = TcpLinkPolicy.REASON_HANDSHAKE_TIMEOUT
                      closedTimeout = true
                      shouldBreak = true
                      break
                    } else {
                      closeReason = "CLOSED"
                      shouldBreak = true
                      break
                    }
                  } else if (policy.isHandshakeExpired(link.linkId, clock.nowMs())) {
                    closeReason = TcpLinkPolicy.REASON_HANDSHAKE_TIMEOUT
                    closedTimeout = true
                    shouldBreak = true
                    break
                  }
                } else if (step.consumed == 0) {
                  break
                }
              }
            }
          } else {
            when (val res = assembler.push(buf, cursor, read - cursor)) {
              is FrameAssembleResult.Fatal -> {
                closeReason = REASON_RECORD_FATAL
                closedFatal = true
                shouldBreak = true
                break
              }
              is FrameAssembleResult.Frames -> {
                cursor = read
                if (res.frames.isNotEmpty()) {
                  policy.recordFramesAssembled(res.frames.size)
                  val ch = link.channel
                  if (ch == null) {
                    closeReason = REASON_CHANNEL_CLOSED
                    shouldBreak = true
                    break
                  }
                  for (recFrame in res.frames) {
                    when (val opened = ch.open(recFrame)) {
                      is OpenResult.Pending -> Unit
                      is OpenResult.Fatal -> {
                        closeReason = REASON_RECORD_FATAL
                        closedFatal = true
                        shouldBreak = true
                        break
                      }
                      is OpenResult.Opened -> {
                        link.lastRxMs = clock.nowMs()
                        val inner = opened.message
                        if (inner.isEmpty()) {
                          closeReason = REASON_RECORD_FATAL
                          closedFatal = true
                          shouldBreak = true
                          break
                        }
                        when (inner[0]) {
                          INNER_TAG_KEEPALIVE_PING -> {
                            // Native idle keepalive PING -> reply PONG silently; zero JS wake-ups.
                            sendKeepaliveInternal(link, INNER_TAG_KEEPALIVE_PONG)
                          }
                          INNER_TAG_KEEPALIVE_PONG -> {
                            // Native idle keepalive PONG -> lastRxMs refreshed; zero JS wake-ups.
                          }
                          INNER_TAG_APP_MESSAGE -> {
                            val appPayload = inner.copyOfRange(1, inner.size)
                            policy.recordMessageReceived()
                            safeEmit(TcpManagerEvent.MessageReceived(linkId = link.linkId, message = appPayload))
                          }
                          else -> {
                            closeReason = REASON_RECORD_FATAL
                            closedFatal = true
                            shouldBreak = true
                            break
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
        if (shouldBreak) {
          break
        }
      }
    } catch (_: Throwable) {
      closeReason = if (running.get() && !link.closed) "IO_ERROR" else "CLOSED"
    } finally {
      closeLinkInternal(link, closeReason, fatal = closedFatal, timeout = closedTimeout)
      val writer = link.writerThread
      if (writer != null && writer !== Thread.currentThread()) {
        writer.interrupt()
      }
    }
  }

  private enum class WaitOutcome {
    ESTABLISHED,
    TIMEOUT,
    CLOSED
  }

  private fun awaitEstablishedOrDeadline(link: ActiveLink): WaitOutcome {
    synchronized(link.phaseMonitor) {
      while (running.get() && !link.closed && !link.established) {
        if (policy.isHandshakeExpired(link.linkId, clock.nowMs())) {
          return WaitOutcome.TIMEOUT
        }
        try {
          link.phaseMonitor.wait(50L)
        } catch (_: InterruptedException) {
          return WaitOutcome.CLOSED
        }
      }
      return when {
        link.established && !link.closed -> WaitOutcome.ESTABLISHED
        else -> WaitOutcome.CLOSED
      }
    }
  }

  /**
   * Closing the socket wakes the link's own reader, which then closes the link too. The first caller
   * decides the reason and the counters. Any other caller waits until the link is gone and reported,
   * so a replaced link is always reported closed before its successor is established.
   */
  private fun closeLinkInternal(
    link: ActiveLink,
    reason: String,
    fatal: Boolean,
    timeout: Boolean
  ) {
    synchronized(link.closeLock) {
      if (link.closeClaimed) return
      link.closeClaimed = true
      val wasEstablished = link.established
      val peerId = link.authenticatedPeerIdHex ?: link.claimedPeerIdHex
      link.closeResources()
      activeLinks.remove(link.linkId)
      policy.removeLink(link.linkId, fatal = fatal, timeout = timeout)
      safeEmit(
        TcpManagerEvent.LinkClosed(
          linkId = link.linkId,
          reason = reason,
          peerIdHex = peerId,
          wasEstablished = wasEstablished
        )
      )
    }
  }

  private fun safeEmit(event: TcpManagerEvent) {
    runCatching { onEvent(event) }
  }
}
