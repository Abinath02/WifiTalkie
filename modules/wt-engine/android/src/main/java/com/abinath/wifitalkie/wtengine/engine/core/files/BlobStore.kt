package com.abinath.wifitalkie.wtengine.engine.core.files

import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolHelpers
import java.io.File
import java.io.InputStream
import java.io.RandomAccessFile
import java.security.MessageDigest

/**
 * Content-addressed file store (ADR-044). A complete file is named by the SHA-256 of its bytes;
 * a download in progress lives in `<hash>.part` and becomes `<hash>` only if its content hashes
 * to that name. Names are checked against a strict pattern, so a request can never reach a path
 * outside [dir]. Pure JVM: unit-tested without Android.
 */
class BlobStore(private val dir: File, private val maxBytes: Long = MAX_BYTES) {
  data class Stat(val state: String, val size: Long)
  data class Put(val hash: String, val size: Long)

  init {
    dir.mkdirs()
  }

  fun isHash(hash: String): Boolean = HASH_RE.matches(hash)

  fun completeFile(hash: String): File? = if (isHash(hash)) File(dir, hash) else null

  private fun partFile(hash: String): File = File(dir, "$hash.part")

  @Synchronized
  fun stat(hash: String): Stat {
    if (!isHash(hash)) return Stat("missing", 0)
    val c = File(dir, hash)
    if (c.isFile) return Stat("complete", c.length())
    val p = partFile(hash)
    return if (p.isFile) Stat("partial", p.length()) else Stat("missing", 0)
  }

  @Synchronized
  fun read(hash: String, offset: Long, length: Int): ByteArray? {
    val f = completeFile(hash) ?: return null
    if (!f.isFile || offset < 0 || length <= 0 || offset >= f.length()) return null
    val n = minOf(length.toLong(), f.length() - offset).toInt()
    RandomAccessFile(f, "r").use { raf ->
      raf.seek(offset)
      val out = ByteArray(n)
      raf.readFully(out)
      return out
    }
  }

  /** Starts (or restarts) a download of [size] bytes. */
  @Synchronized
  fun begin(hash: String, size: Long): Boolean {
    if (!isHash(hash) || size <= 0 || size > maxBytes) return false
    if (File(dir, hash).isFile) return true
    RandomAccessFile(partFile(hash), "rw").use { it.setLength(size) }
    return true
  }

  @Synchronized
  fun write(hash: String, offset: Long, bytes: ByteArray): Boolean {
    if (!isHash(hash)) return false
    val p = partFile(hash)
    if (!p.isFile || offset < 0 || offset + bytes.size > p.length()) return false
    RandomAccessFile(p, "rw").use { raf ->
      raf.seek(offset)
      raf.write(bytes)
    }
    return true
  }

  /** Accepts the download only if its content hashes to [hash]; a mismatch deletes it. */
  @Synchronized
  fun finish(hash: String): Boolean {
    if (!isHash(hash)) return false
    val done = File(dir, hash)
    val p = partFile(hash)
    if (done.isFile) {
      p.delete()
      return true
    }
    if (!p.isFile) return false
    val actual = p.inputStream().use { sha256Hex(it) }
    if (actual != hash) {
      p.delete()
      return false
    }
    return p.renameTo(done)
  }

  /** Stores a stream (up to the size limit); null when it is empty or too big. */
  fun putStream(input: InputStream): Put? {
    val tmp = File.createTempFile("in-", ".tmp", dir)
    try {
      val md = MessageDigest.getInstance("SHA-256")
      var total = 0L
      tmp.outputStream().use { out ->
        val buf = ByteArray(64 * 1024)
        while (true) {
          val n = input.read(buf)
          if (n < 0) break
          total += n
          if (total > maxBytes) return null
          md.update(buf, 0, n)
          out.write(buf, 0, n)
        }
      }
      if (total == 0L) return null
      val hash = ProtocolHelpers.bytesToHex(md.digest())
      synchronized(this) {
        val done = File(dir, hash)
        if (!done.isFile && !tmp.renameTo(done)) return null
      }
      return Put(hash, total)
    } finally {
      tmp.delete()
    }
  }

  fun putBytes(bytes: ByteArray): Put? = putStream(bytes.inputStream())

  companion object {
    const val MAX_BYTES = 10L * 1024 * 1024
    private val HASH_RE = Regex("^[0-9a-f]{64}$")

    fun sha256Hex(input: InputStream): String {
      val md = MessageDigest.getInstance("SHA-256")
      val buf = ByteArray(64 * 1024)
      while (true) {
        val n = input.read(buf)
        if (n < 0) break
        md.update(buf, 0, n)
      }
      return ProtocolHelpers.bytesToHex(md.digest())
    }
  }
}
