package com.abinath.wifitalkie.wtengine.engine.android.net

import com.abinath.wifitalkie.wtengine.engine.core.net.UdpOut
import com.abinath.wifitalkie.wtengine.engine.core.net.UdpSendResult
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.util.concurrent.atomic.AtomicBoolean

/**
 * UDP socket adapter implementing UdpOut.
 *
 * - Binds DatagramSocket with SO_REUSEADDR (and optional Wi-Fi Network binding).
 * - Receive loop runs on its own thread ("wt-udp-rx") with a bounded 1,500-byte buffer,
 *   copies each datagram, and dispatches onto the engine HandlerThread via `dispatchToEngine`.
 * - Deterministic, idempotent stop(): closes socket, interrupts & joins rx thread with timeout.
 * - Never logs key material or raw datagram bytes.
 */
class UdpAdapter(
  private val dispatchToEngine: (Runnable) -> Unit,
  private val onDatagram: (srcIp: String, srcPort: Int, bytes: ByteArray) -> Unit
) : UdpOut {
  companion object {
    const val MAX_RX_BUFFER_BYTES: Int = 1_500
    const val THREAD_JOIN_TIMEOUT_MS: Long = 1_500L
    const val RX_THREAD_NAME: String = "wt-udp-rx"
  }

  private val guard = Any()
  private val running = AtomicBoolean(false)

  @Volatile
  private var socket: DatagramSocket? = null
  private var rxThread: Thread? = null

  @Volatile
  private var boundPort: Int = 0

  fun localPort(): Int = boundPort

  fun isRunning(): Boolean = running.get()

  fun start(
    port: Int,
    bindNetwork: ((DatagramSocket) -> Unit)? = null
  ): Int = synchronized(guard) {
    if (running.get()) {
      return@synchronized boundPort
    }

    val sock = DatagramSocket(null)
    try {
      sock.reuseAddress = true
      sock.bind(InetSocketAddress(port))
      if (bindNetwork != null) {
        runCatching { bindNetwork(sock) }
      }
    } catch (t: Throwable) {
      runCatching { sock.close() }
      throw t
    }

    socket = sock
    boundPort = sock.localPort
    running.set(true)

    val thread = Thread(
      { runReceiveLoop(sock) },
      RX_THREAD_NAME
    ).apply {
      isDaemon = true
      start()
    }
    rxThread = thread
    boundPort
  }

  override fun send(ip: String, port: Int, bytes: ByteArray): UdpSendResult {
    val sock = socket
    if (!running.get() || sock == null || sock.isClosed) {
      return UdpSendResult.Err("SOCKET_CLOSED")
    }
    return try {
      val address = InetAddress.getByName(ip)
      val packet = DatagramPacket(bytes, bytes.size, address, port)
      sock.send(packet)
      UdpSendResult.Ok
    } catch (t: Throwable) {
      UdpSendResult.Err(t.javaClass.simpleName)
    }
  }

  fun stop() {
    val threadToJoin: Thread?
    val sockToClose: DatagramSocket?
    synchronized(guard) {
      running.set(false)
      sockToClose = socket
      socket = null
      boundPort = 0
      threadToJoin = rxThread
      rxThread = null
    }

    runCatching { sockToClose?.close() }
    if (threadToJoin != null && threadToJoin !== Thread.currentThread()) {
      threadToJoin.interrupt()
      runCatching { threadToJoin.join(THREAD_JOIN_TIMEOUT_MS) }
    }
  }

  private fun runReceiveLoop(sock: DatagramSocket) {
    val buffer = ByteArray(MAX_RX_BUFFER_BYTES)
    val packet = DatagramPacket(buffer, buffer.size)

    while (running.get() && !sock.isClosed) {
      try {
        packet.setData(buffer, 0, buffer.size)
        sock.receive(packet)
        if (!running.get()) {
          break
        }
        val len = packet.length
        if (len <= 0) {
          continue
        }
        val srcIp = packet.address?.hostAddress ?: continue
        val srcPort = packet.port
        val copy = buffer.copyOf(len)
        dispatchToEngine(
          Runnable {
            onDatagram(srcIp, srcPort, copy)
          }
        )
      } catch (_: Throwable) {
        if (!running.get() || sock.isClosed) {
          break
        }
      }
    }
  }
}
