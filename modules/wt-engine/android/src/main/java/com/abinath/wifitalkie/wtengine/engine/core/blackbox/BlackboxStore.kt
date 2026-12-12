package com.abinath.wifitalkie.wtengine.engine.core.blackbox

import java.io.BufferedOutputStream
import java.io.DataInputStream
import java.io.EOFException
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder

/** Who spoke in a recorded burst: this phone (TX) or a teammate (RX). */
enum class BurstDirection(val code: Int) {
  TX(0),
  RX(1);

  companion object {
    fun of(code: Int): BurstDirection? = values().firstOrNull { it.code == code }
  }
}

data class BurstInfo(
  val id: String,
  val direction: BurstDirection,
  val roomId: Long,
  val talkerShortIdHex: String,
  val startWallMs: Long,
  val durationMs: Long,
  val packets: Int,
  val bytes: Long
)

data class BurstPacket(val seq: Long, val offsetMs: Long, val payload: ByteArray)

/**
 * Blackbox recording store (ADR-045): one file per talk burst, holding the Opus packets exactly
 * as they were sent or received. Nothing is decoded or re-encoded while recording.
 *
 * File `<startMs>_<dir>_<n>.wtbb`, big-endian:
 * - header (44 B): "WTBB" | version(1) | dir(1) | 0(2) | roomId(8) | startWallMs(8) |
 *   talkerShortId(8) | durationMs(u32) | packets(u32) | 0(4)
 * - records: seq(u32) | offsetMs(u32) | len(u16) | Opus packet
 *
 * durationMs/packets are written when the burst ends. A burst cut short (app killed) keeps 0
 * there; [list] then counts its records instead.
 *
 * Retention: after every finished burst the oldest files go until the total is under
 * [maxTotalBytes] and nothing is older than [maxAgeMs]. Methods are synchronized: the engine thread records while the UI lists and plays.
 */
class BlackboxStore(
  private val dir: File,
  private val maxTotalBytes: Long = MAX_TOTAL_BYTES,
  private val maxAgeMs: Long = MAX_AGE_MS,
  private val maxBurstPackets: Int = MAX_BURST_PACKETS
) {
  companion object {
    const val MAX_TOTAL_BYTES: Long = 64L * 1024 * 1024
    const val MAX_AGE_MS: Long = 7L * 24 * 60 * 60 * 1000
    /** 10 minutes of 20 ms frames: a stuck floor never fills the disk with one burst. */
    const val MAX_BURST_PACKETS: Int = 30_000
    const val HEADER_BYTES = 44
    const val SHORT_ID_BYTES = 8
    const val MAX_PACKET_BYTES = 1500
    private const val VERSION = 1
    private const val EXT = ".wtbb"
    private val MAGIC = byteArrayOf('W'.code.toByte(), 'T'.code.toByte(), 'B'.code.toByte(), 'B'.code.toByte())
    private val ID_RE = Regex("^[0-9]{1,15}_[01]_[0-9]{1,6}$")

    fun isId(id: String): Boolean = ID_RE.matches(id)
  }

  private class Open(
    val file: File,
    val out: BufferedOutputStream,
    val startWallMs: Long,
    var packets: Int = 0,
    var lastOffsetMs: Long = 0L
  )

  private val open = HashMap<String, Open>()
  private var counter = 0

  private fun key(direction: BurstDirection, roomId: Long) = "${direction.code}:$roomId"

  @Synchronized
  fun isOpen(direction: BurstDirection, roomId: Long): Boolean = open.containsKey(key(direction, roomId))

  /** Starts a burst; an open burst for the same direction and room is finished first. */
  @Synchronized
  fun begin(direction: BurstDirection, roomId: Long, talkerShortId: ByteArray, wallMs: Long): Boolean {
    end(direction, roomId, wallMs)
    if (talkerShortId.size != SHORT_ID_BYTES) return false
    if (!dir.isDirectory && !dir.mkdirs()) return false
    counter = (counter + 1) % 1_000_000
    val file = File(dir, "${wallMs.coerceAtLeast(0L)}_${direction.code}_$counter$EXT")
    val header = ByteBuffer.allocate(HEADER_BYTES).order(ByteOrder.BIG_ENDIAN)
    header.put(MAGIC).put(VERSION.toByte()).put(direction.code.toByte()).putShort(0)
    header.putLong(roomId).putLong(wallMs).put(talkerShortId).putInt(0).putInt(0).putInt(0)
    val out = try {
      BufferedOutputStream(FileOutputStream(file), 16 * 1024).also { it.write(header.array()) }
    } catch (_: Throwable) {
      return false
    }
    open[key(direction, roomId)] = Open(file, out, wallMs)
    return true
  }

  /** Appends one packet to the open burst; ignored when none is open or the burst is full. */
  @Synchronized
  fun packet(direction: BurstDirection, roomId: Long, seq: Long, wallMs: Long, payload: ByteArray): Boolean {
    val o = open[key(direction, roomId)] ?: return false
    if (payload.isEmpty() || payload.size > MAX_PACKET_BYTES || o.packets >= maxBurstPackets) return false
    val offset = (wallMs - o.startWallMs).coerceIn(0L, 0xFFFF_FFFFL)
    val rec = ByteBuffer.allocate(10).order(ByteOrder.BIG_ENDIAN)
    rec.putInt((seq and 0xFFFF_FFFFL).toInt()).putInt(offset.toInt()).putShort(payload.size.toShort())
    return try {
      o.out.write(rec.array())
      o.out.write(payload)
      o.packets += 1
      o.lastOffsetMs = offset
      true
    } catch (_: Throwable) {
      false
    }
  }

  /** Finishes a burst: writes its length, drops it if empty, then applies retention. */
  @Synchronized
  fun end(direction: BurstDirection, roomId: Long, wallMs: Long) {
    val o = open.remove(key(direction, roomId)) ?: return
    runCatching { o.out.close() }
    if (o.packets == 0) {
      o.file.delete()
      return
    }
    val duration = maxOf(o.lastOffsetMs + FRAME_MS, (wallMs - o.startWallMs)).coerceIn(0L, 0xFFFF_FFFFL)
    runCatching {
      RandomAccessFile(o.file, "rw").use { raf ->
        raf.seek(32)
        raf.writeInt(duration.toInt())
        raf.writeInt(o.packets)
      }
    }
    prune(wallMs)
  }

  @Synchronized
  fun endAll(wallMs: Long) {
    for (k in open.keys.toList()) {
      val (d, r) = k.split(":")
      end(BurstDirection.of(d.toInt())!!, r.toLong(), wallMs)
    }
  }

  private fun files(): List<File> =
    (dir.listFiles() ?: emptyArray()).filter { it.isFile && it.name.endsWith(EXT) && isId(it.name.removeSuffix(EXT)) }

  private fun openFiles(): Set<File> = open.values.map { it.file }.toSet()

  /** Newest first. Files that are not blackbox bursts are skipped. */
  @Synchronized
  fun list(): List<BurstInfo> {
    val busy = openFiles()
    return files().filter { it !in busy }.mapNotNull { readInfo(it) }.sortedByDescending { it.startWallMs }
  }

  @Synchronized
  fun totalBytes(): Long = files().sumOf { it.length() }

  private fun readInfo(f: File): BurstInfo? {
    val bytes = f.length()
    if (bytes < HEADER_BYTES) return null
    return runCatching {
      DataInputStream(f.inputStream().buffered()).use { inp ->
        val magic = ByteArray(4).also { inp.readFully(it) }
        if (!magic.contentEquals(MAGIC) || inp.readUnsignedByte() != VERSION) return null
        val direction = BurstDirection.of(inp.readUnsignedByte()) ?: return null
        inp.readShort()
        val roomId = inp.readLong()
        val start = inp.readLong()
        val sid = ByteArray(SHORT_ID_BYTES).also { inp.readFully(it) }
        var duration = inp.readInt().toLong() and 0xFFFF_FFFFL
        var packets = inp.readInt()
        inp.readInt()
        if (packets == 0) {
          // Cut short: count what was written.
          var last = 0L
          while (true) {
            try {
              inp.readInt()
              last = inp.readInt().toLong() and 0xFFFF_FFFFL
              val len = inp.readUnsignedShort()
              skipFully(inp, len.toLong())
              packets += 1
            } catch (_: EOFException) {
              break
            }
          }
          duration = if (packets > 0) last + FRAME_MS else 0L
        }
        if (packets <= 0) return null
        BurstInfo(
          id = f.name.removeSuffix(EXT),
          direction = direction,
          roomId = roomId,
          talkerShortIdHex = sid.joinToString("") { "%02x".format(it) },
          startWallMs = start,
          durationMs = duration,
          packets = packets,
          bytes = bytes
        )
      }
    }.getOrNull()
  }

  /** Packets in sequence order, duplicates removed; null for an unknown or bad id. */
  @Synchronized
  fun read(id: String): List<BurstPacket>? {
    if (!isId(id)) return null
    val f = File(dir, id + EXT)
    if (!f.isFile || f in openFiles()) return null
    readInfo(f) ?: return null
    val out = ArrayList<BurstPacket>()
    runCatching {
      DataInputStream(f.inputStream().buffered()).use { inp ->
        skipFully(inp, HEADER_BYTES.toLong())
        while (true) {
          val seq: Long
          try {
            seq = inp.readInt().toLong() and 0xFFFF_FFFFL
          } catch (_: EOFException) {
            break
          }
          val offset = inp.readInt().toLong() and 0xFFFF_FFFFL
          val len = inp.readUnsignedShort()
          if (len == 0 || len > MAX_PACKET_BYTES) break
          val payload = ByteArray(len)
          try {
            inp.readFully(payload)
          } catch (_: EOFException) {
            break
          }
          out.add(BurstPacket(seq, offset, payload))
        }
      }
    }
    return out.distinctBy { it.seq }.sortedBy { it.seq }
  }

  @Synchronized
  fun delete(id: String): Boolean {
    if (!isId(id)) return false
    val f = File(dir, id + EXT)
    if (f in openFiles()) return false
    return f.delete()
  }

  /** Deletes every finished burst; open ones keep recording. */
  @Synchronized
  fun deleteAll(): Int {
    val busy = openFiles()
    return files().filter { it !in busy }.count { it.delete() }
  }

  /** Oldest first: drops files past the age limit, then until the total fits. */
  @Synchronized
  fun prune(nowWallMs: Long) {
    val busy = openFiles()
    val all = files().filter { it !in busy }.sortedBy { startOf(it) }.toMutableList()
    var total = all.sumOf { it.length() } + busy.sumOf { it.length() }
    val it = all.iterator()
    while (it.hasNext()) {
      val f = it.next()
      val old = nowWallMs - startOf(f) > maxAgeMs
      if (!old && total <= maxTotalBytes) break
      val len = f.length()
      if (f.delete()) total -= len
    }
  }

  private fun startOf(f: File): Long = f.name.substringBefore('_').toLongOrNull() ?: 0L
}

private const val FRAME_MS = 20L

private fun skipFully(inp: DataInputStream, n: Long) {
  var left = n
  while (left > 0) {
    val s = inp.skip(left)
    if (s <= 0) {
      if (inp.read() < 0) throw EOFException()
      left -= 1
    } else {
      left -= s
    }
  }
}
