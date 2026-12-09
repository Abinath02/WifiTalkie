package com.abinath.wifitalkie.wtengine.engine.core.crypto

import java.security.MessageDigest
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

object Hkdf {
  const val HASH_LEN: Int = 32
  private const val HMAC_ALG = "HmacSHA256"

  fun sha256(data: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(data)

  fun constantTimeEquals(a: ByteArray, b: ByteArray): Boolean = MessageDigest.isEqual(a, b)

  fun hmacSha256(key: ByteArray, data: ByteArray): ByteArray {
    // SecretKeySpec rejects a zero-length key on JVM/Android.
    // HMAC zero-pads keys shorter than the 64-byte block size, so ByteArray(32) is identical.
    val effectiveKey = if (key.isEmpty()) ByteArray(HASH_LEN) else key
    val mac = Mac.getInstance(HMAC_ALG)
    mac.init(SecretKeySpec(effectiveKey, HMAC_ALG))
    return mac.doFinal(data)
  }

  fun extract(salt: ByteArray?, ikm: ByteArray): ByteArray {
    val effectiveSalt = if (salt == null || salt.isEmpty()) ByteArray(HASH_LEN) else salt
    return hmacSha256(effectiveSalt, ikm)
  }

  fun expand(prk: ByteArray, info: ByteArray, length: Int): ByteArray {
    require(prk.size >= HASH_LEN) { "HKDF PRK must be at least $HASH_LEN bytes, got ${prk.size}" }
    require(length in 0..(255 * HASH_LEN)) {
      "HKDF output length must be in 0..${255 * HASH_LEN}, got $length"
    }
    if (length == 0) {
      return ByteArray(0)
    }

    val blocks = (length + HASH_LEN - 1) / HASH_LEN
    val out = ByteArray(length)
    var prev = ByteArray(0)
    var offset = 0

    val mac = Mac.getInstance(HMAC_ALG)
    val keySpec = SecretKeySpec(prk, HMAC_ALG)

    for (counter in 1..blocks) {
      mac.init(keySpec)
      if (prev.isNotEmpty()) {
        mac.update(prev)
      }
      if (info.isNotEmpty()) {
        mac.update(info)
      }
      mac.update(counter.toByte())
      val t = mac.doFinal()
      val copyLen = minOf(HASH_LEN, length - offset)
      t.copyInto(out, destinationOffset = offset, startIndex = 0, endIndex = copyLen)
      prev = t
      offset += copyLen
    }

    return out
  }

  fun deriveKey(ikm: ByteArray, salt: ByteArray?, info: ByteArray, length: Int): ByteArray {
    val prk = extract(salt, ikm)
    try {
      return expand(prk, info, length)
    } finally {
      prk.fill(0)
    }
  }
}
