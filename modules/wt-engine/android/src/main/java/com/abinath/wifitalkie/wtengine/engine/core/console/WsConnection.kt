package com.abinath.wifitalkie.wtengine.engine.core.console

import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.security.MessageDigest
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Minimal RFC 6455 server side for the console voice socket (ADR-053), the Kotlin twin of
 * hub/src/http/websocket.ts: no extensions or subprotocols, client frames must be masked,
 * messages capped at [MAX_MESSAGE]. [run] reads on the caller's thread; writes go through a
 * queue drained by a writer thread, so a slow browser never blocks the engine thread.
 */
class WsConnection(
  private val input: InputStream,
  private val output: OutputStream,
  private val closeSocket: () -> Unit
) {
  companion object {
    const val MAX_MESSAGE = 64 * 1024
    private const val GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
    private const val OP_CONT = 0x0
    private const val OP_TEXT = 0x1
    private const val OP_BINARY = 0x2
    private const val OP_CLOSE = 0x8
    private const val OP_PING = 0x9
    private const val OP_PONG = 0xa

    fun acceptKey(key: String): String =
      base64(MessageDigest.getInstance("SHA-1").digest((key + GUID).toByteArray(Charsets.US_ASCII)))

    /** A Sec-WebSocket-Key is 16 random bytes in base64: 22 characters and "==". */
    fun isValidKey(key: String?): Boolean =
      key != null && Regex("^[A-Za-z0-9+/]{22}==$").matches(key)

    private const val B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

    fun base64(data: ByteArray): String {
      val sb = StringBuilder()
      var i = 0
      while (i < data.size) {
        val b0 = data[i].toInt() and 0xff
        val b1 = if (i + 1 < data.size) data[i + 1].toInt() and 0xff else 0
        val b2 = if (i + 2 < data.size) data[i + 2].toInt() and 0xff else 0
        sb.append(B64[b0 shr 2])
        sb.append(B64[((b0 and 3) shl 4) or (b1 shr 4)])
        sb.append(if (i + 1 < data.size) B64[((b1 and 15) shl 2) or (b2 shr 6)] else '=')
        sb.append(if (i + 2 < data.size) B64[b2 and 63] else '=')
        i += 3
      }
      return sb.toString()
    }

    fun encodeFrame(op: Int, payload: ByteArray): ByteArray {
      val n = payload.size
      val header = when {
        n < 126 -> byteArrayOf((0x80 or op).toByte(), n.toByte())
        n < 65536 -> byteArrayOf((0x80 or op).toByte(), 126, (n shr 8).toByte(), n.toByte())
        else -> ByteArray(10).also { h ->
          h[0] = (0x80 or op).toByte()
          h[1] = 127
          for (k in 0 until 8) h[9 - k] = (n.toLong() shr (8 * k)).toByte()
        }
      }
      return header + payload
    }
  }

  interface Handlers {
    fun onText(text: String) {}
    fun onBinary(data: ByteArray) {}
    fun onClose() {}
  }

  @Volatile var handlers: Handlers = object : Handlers {}
  private val closed = AtomicBoolean(false)
  private val queue = LinkedBlockingQueue<ByteArray>()
  private val queued = AtomicInteger(0)
  private val poison = ByteArray(0)
  private val writer = Thread({ writeLoop() }, "wt-console-ws-w").apply { isDaemon = true }

  val isOpen: Boolean get() = !closed.get()

  /** Bytes waiting to be written (used to skip voice for a slow client). */
  val buffered: Int get() = queued.get()

  fun sendText(text: String) = send(OP_TEXT, text.toByteArray(Charsets.UTF_8))

  fun sendBinary(data: ByteArray) = send(OP_BINARY, data)

  fun close(code: Int = 1000) {
    if (closed.get()) return
    send(OP_CLOSE, byteArrayOf((code shr 8).toByte(), code.toByte()))
    finish()
  }

  /** Reads frames until the socket ends. Blocks the calling thread. */
  fun run() {
    writer.start()
    try {
      readLoop()
    } catch (_: IOException) {
      // socket gone
    } catch (_: RuntimeException) {
      // bad frame
    } finally {
      finish()
    }
  }

  private fun send(op: Int, payload: ByteArray) {
    if (closed.get()) return
    val frame = encodeFrame(op, payload)
    queued.addAndGet(frame.size)
    queue.offer(frame)
  }

  private fun writeLoop() {
    try {
      while (true) {
        val f = queue.take()
        if (f === poison) break
        queued.addAndGet(-f.size)
        output.write(f)
        output.flush()
      }
    } catch (_: Exception) {
      // socket gone or interrupted
    } finally {
      closeSocket()
    }
  }

  private fun readFully(n: Int): ByteArray {
    val b = ByteArray(n)
    var off = 0
    while (off < n) {
      val r = input.read(b, off, n - off)
      if (r < 0) throw IOException("eof")
      off += r
    }
    return b
  }

  private fun readLoop() {
    var fragments = java.io.ByteArrayOutputStream()
    var fragmentOp = 0
    while (!closed.get()) {
      val h = readFully(2)
      val b0 = h[0].toInt() and 0xff
      val b1 = h[1].toInt() and 0xff
      val fin = (b0 and 0x80) != 0
      val op = b0 and 0x0f
      if ((b0 and 0x70) != 0 || (b1 and 0x80) == 0) return close(1002)
      var len = (b1 and 0x7f).toLong()
      if (len == 126L) {
        val e = readFully(2)
        len = (((e[0].toInt() and 0xff) shl 8) or (e[1].toInt() and 0xff)).toLong()
      } else if (len == 127L) {
        val e = readFully(8)
        len = 0
        for (k in 0 until 8) len = (len shl 8) or (e[k].toLong() and 0xff)
      }
      if (len < 0 || len > MAX_MESSAGE) return close(1009)
      val mask = readFully(4)
      val payload = readFully(len.toInt())
      for (i in payload.indices) payload[i] = (payload[i].toInt() xor mask[i and 3].toInt()).toByte()
      if (op >= 0x8) {
        if (!fin || payload.size > 125) return close(1002)
        when (op) {
          OP_CLOSE -> return close(1000)
          OP_PING -> send(OP_PONG, payload)
          OP_PONG -> Unit
          else -> return close(1002)
        }
        continue
      }
      if (op == OP_CONT) {
        if (fragmentOp == 0) return close(1002)
      } else {
        if (fragmentOp != 0) return close(1002)
        if (op != OP_TEXT && op != OP_BINARY) return close(1003)
        fragmentOp = op
      }
      if (fragments.size() + payload.size > MAX_MESSAGE) return close(1009)
      fragments.write(payload)
      if (!fin) continue
      val message = fragments.toByteArray()
      val kind = fragmentOp
      fragments = java.io.ByteArrayOutputStream()
      fragmentOp = 0
      try {
        if (kind == OP_TEXT) handlers.onText(String(message, Charsets.UTF_8))
        else handlers.onBinary(message)
      } catch (_: Exception) {
        // a bad message must not take the server down
      }
    }
  }

  private fun finish() {
    if (!closed.compareAndSet(false, true)) return
    queue.offer(poison)
    try {
      handlers.onClose()
    } catch (_: Exception) {
      // ignore
    }
  }
}
