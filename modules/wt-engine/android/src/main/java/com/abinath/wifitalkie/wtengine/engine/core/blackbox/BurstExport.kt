package com.abinath.wifitalkie.wtengine.engine.core.blackbox

import com.abinath.wifitalkie.wtengine.engine.core.audio.OpusConfig
import java.io.ByteArrayOutputStream
import java.io.OutputStream

/** Lost packets play as silence, at most this many in a row. */
const val MAX_GAP_FRAMES = 25L

/** One entry per packet or 20 ms of loss; null is a lost packet. */
fun burstFrames(packets: List<BurstPacket>): List<ByteArray?> {
  val out = ArrayList<ByteArray?>(packets.size)
  var prev: Long? = null
  for (p in packets) {
    val gap = prev?.let { (p.seq - it - 1).coerceIn(0L, MAX_GAP_FRAMES) } ?: 0L
    repeat(gap.toInt()) { out.add(null) }
    out.add(p.payload)
    prev = p.seq
  }
  return out
}

/** A recording for the file; [label] says who spoke and when. */
data class ExportPart(val id: String, val label: String)

/**
 * Writes recorded bursts one after the other into one Ogg Opus file (RFC 7845, ADR-075). The
 * packets go in as they were recorded, nothing is decoded. Every burst is a chapter
 * (`CHAPTER001=…`, `CHAPTER001NAME=…`), and half a second of silence lies between two.
 */
object BurstExport {
  const val MAX_PARTS = 200
  const val MAX_LABEL_CHARS = 80
  private const val SPACE_FRAMES = 25
  /** The tags must fit one Ogg page (65,025 bytes). */
  private const val MAX_TAG_BYTES = 60_000
  private const val VENDOR = "WifiTalkie"

  /** A 20 ms Opus packet that decodes to silence. */
  private val SILENCE = byteArrayOf(0xF8.toByte(), 0xFF.toByte(), 0xFE.toByte())

  /** False when none of the recordings could be read. Reads each one twice, never all at once. */
  fun write(parts: List<ExportPart>, read: (String) -> List<BurstPacket>?, out: OutputStream): Boolean {
    val chapters = ArrayList<Pair<Long, String>>()
    val found = ArrayList<ExportPart>()
    var at = 0L
    for (part in parts.take(MAX_PARTS)) {
      val frames = frames(read(part.id) ?: continue)
      if (frames.isEmpty()) continue
      if (found.isNotEmpty()) at += SPACE_FRAMES * OpusConfig.SAMPLES_PER_FRAME_48K
      chapters.add(at to part.label)
      found.add(part)
      at += frames.sumOf { samplesIn(it).toLong() }
    }
    if (found.isEmpty()) return false
    val ogg = OggPages(out)
    ogg.header(OpusConfig.opusHead())
    ogg.header(tags(chapters))
    found.forEachIndexed { i, part ->
      if (i > 0) repeat(SPACE_FRAMES) { ogg.packet(SILENCE, samplesIn(SILENCE)) }
      for (f in frames(read(part.id) ?: return false)) ogg.packet(f, samplesIn(f))
    }
    ogg.finish()
    return true
  }

  private fun frames(packets: List<BurstPacket>): List<ByteArray> =
    burstFrames(packets).map { if (it == null || samplesIn(it) == 0) SILENCE else it }

  /** Length at 48 kHz from the first bytes (RFC 6716, 3.1); 0 for a packet no decoder takes. */
  fun samplesIn(packet: ByteArray): Int {
    if (packet.isEmpty()) return 0
    val toc = packet[0].toInt() and 0xFF
    val config = toc shr 3
    val frame = when {
      config < 12 -> intArrayOf(480, 960, 1920, 2880)[config and 3]
      config < 16 -> intArrayOf(480, 960)[config and 1]
      else -> intArrayOf(120, 240, 480, 960)[config and 3]
    }
    val count = when (toc and 3) {
      0 -> 1
      3 -> if (packet.size < 2) 0 else packet[1].toInt() and 0x3F
      else -> 2
    }
    return (frame * count).takeIf { it <= 5760 } ?: 0
  }

  private fun tags(chapters: List<Pair<Long, String>>): ByteArray {
    val body = ByteArrayOutputStream()
    var count = 0
    chapters.forEachIndexed { i, (samples, label) ->
      val ms = samples / 48
      val key = "CHAPTER%03d".format(java.util.Locale.ROOT, i + 1)
      val time = "%02d:%02d:%02d.%03d".format(
        java.util.Locale.ROOT, ms / 3_600_000, ms / 60_000 % 60, ms / 1000 % 60, ms % 1000
      )
      val pair = listOf("$key=$time", "${key}NAME=${clean(label)}").map { it.toByteArray(Charsets.UTF_8) }
      if (body.size() + pair.sumOf { it.size + 4 } <= MAX_TAG_BYTES) {
        for (c in pair) {
          body.write(le(c.size.toLong(), 4))
          body.write(c)
        }
        count += 2
      }
    }
    val vendor = VENDOR.toByteArray(Charsets.UTF_8)
    return "OpusTags".toByteArray(Charsets.US_ASCII) + le(vendor.size.toLong(), 4) + vendor +
      le(count.toLong(), 4) + body.toByteArray()
  }

  /** One line. Cuts at whole characters, so the bytes stay valid UTF-8. */
  private fun clean(label: String): String {
    val out = StringBuilder()
    var n = 0
    var i = 0
    while (i < label.length && n < MAX_LABEL_CHARS) {
      val c = label.codePointAt(i)
      i += Character.charCount(c)
      n += 1
      if (c < 0x20) out.append(' ') else out.appendCodePoint(c)
    }
    return out.toString()
  }

  private fun le(v: Long, n: Int) = ByteArray(n) { (v ushr (8 * it)).toByte() }

  /** Ogg framing (RFC 3533) of one stream whose packets never span pages. */
  private class OggPages(private val out: OutputStream) {
    private val lacing = ByteArrayOutputStream()
    private val body = ByteArrayOutputStream()
    private var packets = 0
    private var granule = 0L
    private var page = 0L

    /** Header packets stand alone on their page. */
    fun header(packet: ByteArray) {
      add(packet)
      flush(if (page == 0L) FIRST else 0)
    }

    fun packet(packet: ByteArray, samples: Int) {
      // Before adding, so the last page always holds something and can carry the end mark.
      if (packets == PACKETS_PER_PAGE || lacing.size() + packet.size / 255 + 1 > 255) flush(0)
      add(packet)
      granule += samples
    }

    fun finish() = flush(LAST)

    private fun add(packet: ByteArray) {
      repeat(packet.size / 255) { lacing.write(255) }
      lacing.write(packet.size % 255)
      body.write(packet)
      packets += 1
    }

    private fun flush(flags: Int) {
      val b = "OggS".toByteArray(Charsets.US_ASCII) + byteArrayOf(0, flags.toByte()) + le(granule, 8) +
        le(SERIAL, 4) + le(page, 4) + le(0, 4) + byteArrayOf(lacing.size().toByte()) +
        lacing.toByteArray() + body.toByteArray()
      le(crc(b), 4).copyInto(b, 22)
      out.write(b)
      page += 1
      packets = 0
      lacing.reset()
      body.reset()
    }
  }

  private const val FIRST = 2
  private const val LAST = 4
  /** One second. */
  private const val PACKETS_PER_PAGE = 50
  /** Only has to differ between streams that share a file. */
  private const val SERIAL = 0x57544242L

  private val CRC = LongArray(256) { i ->
    var r = i.toLong() shl 24
    repeat(8) { r = (if (r and 0x8000_0000L != 0L) (r shl 1) xor 0x04c1_1db7L else r shl 1) and 0xFFFF_FFFFL }
    r
  }

  private fun crc(b: ByteArray): Long {
    var r = 0L
    for (x in b) r = ((r shl 8) and 0xFFFF_FFFFL) xor CRC[((r shr 24) xor (x.toLong() and 0xFF)).toInt()]
    return r
  }
}
