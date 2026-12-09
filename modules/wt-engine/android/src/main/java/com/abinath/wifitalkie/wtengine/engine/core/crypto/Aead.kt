package com.abinath.wifitalkie.wtengine.engine.core.crypto

import java.security.GeneralSecurityException
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

enum class AeadErrorReason {
  AUTH_FAILED,
  INVALID_PARAMETERS
}

sealed class AeadResult {
  data class Ok(val bytes: ByteArray) : AeadResult() {
    override fun equals(other: Any?): Boolean {
      if (this === other) return true
      if (other !is Ok) return false
      return bytes.contentEquals(other.bytes)
    }

    override fun hashCode(): Int = bytes.contentHashCode()
  }

  data class Err(val reason: AeadErrorReason) : AeadResult()
}

object Aead {
  const val AES_256_KEY_SIZE: Int = 32
  const val AES_GCM_NONCE_SIZE: Int = 12
  const val AES_GCM_TAG_SIZE: Int = 16
  private const val AES_GCM_TAG_BITS: Int = 128
  private const val TRANSFORMATION = "AES/GCM/NoPadding"

  /**
   * Seals plaintext with AES-256-GCM returning ciphertext || tag16.
   * Uses a fresh Cipher instance per call to guarantee thread safety and avoid
   * JDK/Conscrypt same-(key, iv) cache rejection on deterministic test vectors.
   */
  fun seal(
    key: ByteArray,
    nonce: ByteArray,
    plaintext: ByteArray,
    aad: ByteArray
  ): AeadResult {
    if (key.size != AES_256_KEY_SIZE || nonce.size != AES_GCM_NONCE_SIZE) {
      return AeadResult.Err(AeadErrorReason.INVALID_PARAMETERS)
    }
    return try {
      val cipher = Cipher.getInstance(TRANSFORMATION)
      val keySpec = SecretKeySpec(key, "AES")
      val gcmSpec = GCMParameterSpec(AES_GCM_TAG_BITS, nonce)
      cipher.init(Cipher.ENCRYPT_MODE, keySpec, gcmSpec)
      if (aad.isNotEmpty()) {
        cipher.updateAAD(aad)
      }
      AeadResult.Ok(cipher.doFinal(plaintext))
    } catch (_: GeneralSecurityException) {
      AeadResult.Err(AeadErrorReason.INVALID_PARAMETERS)
    }
  }

  /**
   * Opens ciphertext || tag16 with AES-256-GCM. Never throws; maps AEADBadTagException
   * and any malformed inputs to AeadErrorReason.AUTH_FAILED.
   */
  fun open(
    key: ByteArray,
    nonce: ByteArray,
    ciphertextWithTag: ByteArray,
    aad: ByteArray
  ): AeadResult {
    if (
      key.size != AES_256_KEY_SIZE ||
      nonce.size != AES_GCM_NONCE_SIZE ||
      ciphertextWithTag.size < AES_GCM_TAG_SIZE
    ) {
      return AeadResult.Err(AeadErrorReason.AUTH_FAILED)
    }
    return try {
      val cipher = Cipher.getInstance(TRANSFORMATION)
      val keySpec = SecretKeySpec(key, "AES")
      val gcmSpec = GCMParameterSpec(AES_GCM_TAG_BITS, nonce)
      cipher.init(Cipher.DECRYPT_MODE, keySpec, gcmSpec)
      if (aad.isNotEmpty()) {
        cipher.updateAAD(aad)
      }
      AeadResult.Ok(cipher.doFinal(ciphertextWithTag))
    } catch (_: AEADBadTagException) {
      AeadResult.Err(AeadErrorReason.AUTH_FAILED)
    } catch (_: GeneralSecurityException) {
      AeadResult.Err(AeadErrorReason.AUTH_FAILED)
    } catch (_: IllegalArgumentException) {
      AeadResult.Err(AeadErrorReason.AUTH_FAILED)
    }
  }
}
