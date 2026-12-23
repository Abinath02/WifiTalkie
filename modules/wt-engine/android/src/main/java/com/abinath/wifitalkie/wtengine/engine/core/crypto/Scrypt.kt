package com.abinath.wifitalkie.wtengine.engine.core.crypto

/**
 * scrypt (RFC 7914). The same function takes 11 to 24 s in JavaScript on a Galaxy A16 (ADR-013),
 * too long for a login. Never log its inputs.
 */
object Scrypt {
  const val MIN_LOG2N = 1
  const val MAX_LOG2N = 17

  /** Null when a parameter is out of range or asks for more than 128 MB. */
  fun derive(
    password: ByteArray,
    salt: ByteArray,
    log2N: Int,
    r: Int,
    p: Int,
    length: Int
  ): ByteArray? {
    if (log2N !in MIN_LOG2N..MAX_LOG2N || r !in 1..16 || p !in 1..16 || length !in 1..64) return null
    val n = 1 shl log2N
    if (128L * r * n > 128L * 1024 * 1024) return null

    val words = 32 * r
    val blocks = pbkdf2OneRound(password, salt, p * 128 * r)
    val x = IntArray(words)
    val y = IntArray(words)
    val v = IntArray(n * words)
    val t = IntArray(16)
    for (i in 0 until p) {
      val off = i * 128 * r
      for (w in 0 until words) {
        val b = off + w * 4
        x[w] = (blocks[b].toInt() and 0xff) or
          ((blocks[b + 1].toInt() and 0xff) shl 8) or
          ((blocks[b + 2].toInt() and 0xff) shl 16) or
          ((blocks[b + 3].toInt() and 0xff) shl 24)
      }
      for (k in 0 until n) {
        System.arraycopy(x, 0, v, k * words, words)
        blockMix(x, y, t, r)
      }
      for (k in 0 until n) {
        val j = (x[words - 16] and (n - 1)) * words
        for (w in 0 until words) x[w] = x[w] xor v[j + w]
        blockMix(x, y, t, r)
      }
      for (w in 0 until words) {
        val b = off + w * 4
        blocks[b] = x[w].toByte()
        blocks[b + 1] = (x[w] ushr 8).toByte()
        blocks[b + 2] = (x[w] ushr 16).toByte()
        blocks[b + 3] = (x[w] ushr 24).toByte()
      }
    }
    val out = pbkdf2OneRound(password, blocks, length)
    v.fill(0)
    x.fill(0)
    y.fill(0)
    blocks.fill(0)
    return out
  }

  /** PBKDF2-HMAC-SHA256 with one iteration. */
  private fun pbkdf2OneRound(password: ByteArray, salt: ByteArray, length: Int): ByteArray {
    val out = ByteArray(length)
    val input = salt.copyOf(salt.size + 4)
    var off = 0
    var i = 1
    while (off < length) {
      input[salt.size] = (i ushr 24).toByte()
      input[salt.size + 1] = (i ushr 16).toByte()
      input[salt.size + 2] = (i ushr 8).toByte()
      input[salt.size + 3] = i.toByte()
      val block = Hkdf.hmacSha256(password, input)
      val take = minOf(block.size, length - off)
      block.copyInto(out, off, 0, take)
      off += take
      i += 1
    }
    return out
  }

  /** b := BlockMix(b), with y as scratch space. */
  private fun blockMix(b: IntArray, y: IntArray, t: IntArray, r: Int) {
    System.arraycopy(b, (2 * r - 1) * 16, t, 0, 16)
    for (i in 0 until 2 * r) {
      for (w in 0 until 16) t[w] = t[w] xor b[i * 16 + w]
      salsa208(t)
      // Even blocks go to the first half, odd blocks to the second.
      val target = if (i and 1 == 0) i / 2 else r + i / 2
      System.arraycopy(t, 0, y, target * 16, 16)
    }
    System.arraycopy(y, 0, b, 0, 32 * r)
  }

  private fun salsa208(b: IntArray) {
    var x0 = b[0]; var x1 = b[1]; var x2 = b[2]; var x3 = b[3]
    var x4 = b[4]; var x5 = b[5]; var x6 = b[6]; var x7 = b[7]
    var x8 = b[8]; var x9 = b[9]; var x10 = b[10]; var x11 = b[11]
    var x12 = b[12]; var x13 = b[13]; var x14 = b[14]; var x15 = b[15]
    for (round in 0 until 4) {
      x4 = x4 xor (x0 + x12).rotateLeft(7); x8 = x8 xor (x4 + x0).rotateLeft(9)
      x12 = x12 xor (x8 + x4).rotateLeft(13); x0 = x0 xor (x12 + x8).rotateLeft(18)
      x9 = x9 xor (x5 + x1).rotateLeft(7); x13 = x13 xor (x9 + x5).rotateLeft(9)
      x1 = x1 xor (x13 + x9).rotateLeft(13); x5 = x5 xor (x1 + x13).rotateLeft(18)
      x14 = x14 xor (x10 + x6).rotateLeft(7); x2 = x2 xor (x14 + x10).rotateLeft(9)
      x6 = x6 xor (x2 + x14).rotateLeft(13); x10 = x10 xor (x6 + x2).rotateLeft(18)
      x3 = x3 xor (x15 + x11).rotateLeft(7); x7 = x7 xor (x3 + x15).rotateLeft(9)
      x11 = x11 xor (x7 + x3).rotateLeft(13); x15 = x15 xor (x11 + x7).rotateLeft(18)
      x1 = x1 xor (x0 + x3).rotateLeft(7); x2 = x2 xor (x1 + x0).rotateLeft(9)
      x3 = x3 xor (x2 + x1).rotateLeft(13); x0 = x0 xor (x3 + x2).rotateLeft(18)
      x6 = x6 xor (x5 + x4).rotateLeft(7); x7 = x7 xor (x6 + x5).rotateLeft(9)
      x4 = x4 xor (x7 + x6).rotateLeft(13); x5 = x5 xor (x4 + x7).rotateLeft(18)
      x11 = x11 xor (x10 + x9).rotateLeft(7); x8 = x8 xor (x11 + x10).rotateLeft(9)
      x9 = x9 xor (x8 + x11).rotateLeft(13); x10 = x10 xor (x9 + x8).rotateLeft(18)
      x12 = x12 xor (x15 + x14).rotateLeft(7); x13 = x13 xor (x12 + x15).rotateLeft(9)
      x14 = x14 xor (x13 + x12).rotateLeft(13); x15 = x15 xor (x14 + x13).rotateLeft(18)
    }
    b[0] += x0; b[1] += x1; b[2] += x2; b[3] += x3
    b[4] += x4; b[5] += x5; b[6] += x6; b[7] += x7
    b[8] += x8; b[9] += x9; b[10] += x10; b[11] += x11
    b[12] += x12; b[13] += x13; b[14] += x14; b[15] += x15
  }
}
