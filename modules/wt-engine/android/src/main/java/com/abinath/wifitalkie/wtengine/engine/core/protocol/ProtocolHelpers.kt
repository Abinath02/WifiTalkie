package com.abinath.wifitalkie.wtengine.engine.core.protocol

object ProtocolHelpers {
  private const val HEX_ALPHABET = "0123456789abcdef"

  /**
   * RFC 1982 serial number comparison for unsigned 32-bit integers.
   * Returns true iff `a` is strictly newer than `b` modulo 2^32.
   * Returns false when `a == b` or at the ambiguous exact half-space (0x80000000).
   */
  fun isNewer(a: Long, b: Long): Boolean {
    val ua = a and 0xFFFFFFFFL
    val ub = b and 0xFFFFFFFFL
    if (ua == ub) {
      return false
    }
    val diff = (ua - ub) and 0xFFFFFFFFL
    return diff < 0x80000000L
  }

  /**
   * RFC 1982 serial number comparison for unsigned 16-bit integers.
   * Returns true iff `a` is strictly newer than `b` modulo 2^16.
   */
  fun isNewerU16(a: Int, b: Int): Boolean {
    val ua = a and 0xFFFF
    val ub = b and 0xFFFF
    if (ua == ub) {
      return false
    }
    val diff = (ua - ub) and 0xFFFF
    return diff < 0x8000
  }

  fun bytesToHex(bytes: ByteArray): String {
    val chars = CharArray(bytes.size * 2)
    for (i in bytes.indices) {
      val v = bytes[i].toInt() and 0xFF
      chars[i * 2] = HEX_ALPHABET[v ushr 4]
      chars[i * 2 + 1] = HEX_ALPHABET[v and 0x0F]
    }
    return String(chars)
  }

  private fun parseHexNibble(ch: Char): Int = when (ch) {
    in '0'..'9' -> ch.code - '0'.code
    in 'a'..'f' -> ch.code - 'a'.code + 10
    in 'A'..'F' -> ch.code - 'A'.code + 10
    else -> -1
  }

  fun hexToBytes(hex: String): ByteArray {
    require(hex.length % 2 == 0) {
      "Hex string must have even length, got ${hex.length}"
    }
    val byteLength = hex.length / 2
    val out = ByteArray(byteLength)
    for (i in 0 until byteLength) {
      val hi = parseHexNibble(hex[i * 2])
      val lo = parseHexNibble(hex[i * 2 + 1])
      require(hi >= 0 && lo >= 0) {
        "Invalid hex character at index ${i * 2}"
      }
      out[i] = ((hi shl 4) or lo).toByte()
    }
    return out
  }

  /**
   * Unsigned bytewise lexicographical comparison.
   * Returns -1 if a < b, 1 if a > b, 0 if identical.
   */
  fun compareBytes(a: ByteArray, b: ByteArray): Int {
    val minLen = if (a.size < b.size) a.size else b.size
    for (i in 0 until minLen) {
      val ua = a[i].toInt() and 0xFF
      val ub = b[i].toInt() and 0xFF
      if (ua < ub) return -1
      if (ua > ub) return 1
    }
    if (a.size < b.size) return -1
    if (a.size > b.size) return 1
    return 0
  }

  fun bytesEqual(a: ByteArray, b: ByteArray): Boolean = compareBytes(a, b) == 0
}
