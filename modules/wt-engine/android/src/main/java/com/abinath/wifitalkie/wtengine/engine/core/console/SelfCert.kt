package com.abinath.wifitalkie.wtengine.engine.core.console

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.math.BigInteger
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.SecureRandom
import java.security.Signature
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.spec.ECGenParameterSpec
import java.security.spec.PKCS8EncodedKeySpec
import java.util.Calendar
import java.util.TimeZone
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext

/**
 * Self-signed TLS certificate for a phone serving the console (ADR-053), same shape as the
 * laptop hub's (hub/src/http/selfCert.ts): browsers allow the microphone and WebCodecs only on a
 * secure origin. X.509 v3, ECDSA P-256 / SHA-256, subjectAltName = the phone's IP + localhost.
 * Kept in the app's private files and remade when the IP is missing or it is near expiry.
 */
object SelfCert {
  private const val VALID_DAYS = 820L
  /** Apple's browsers refuse certificates valid for longer, so older ones are made again. */
  private const val MAX_VALID_MS = 825L * 24 * 3600 * 1000
  private const val RENEW_BEFORE_MS = 30L * 24 * 3600 * 1000
  private val OID_ECDSA_SHA256 = byteArrayOf(0x2a, 0x86.toByte(), 0x48, 0xce.toByte(), 0x3d, 0x04, 0x03, 0x02)
  private val OID_CN = byteArrayOf(0x55, 0x04, 0x03)
  private val OID_SAN = byteArrayOf(0x55, 0x1d, 0x11)
  private val OID_BASIC_CONSTRAINTS = byteArrayOf(0x55, 0x1d, 0x13)
  private val OID_EXT_KEY_USAGE = byteArrayOf(0x55, 0x1d, 0x25)
  private val OID_SERVER_AUTH = byteArrayOf(0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x01)

  class Cert(val keyPkcs8: ByteArray, val certDer: ByteArray) {
    val x509: X509Certificate by lazy {
      CertificateFactory.getInstance("X.509")
        .generateCertificate(ByteArrayInputStream(certDer)) as X509Certificate
    }

    /** SHA-256 of the DER certificate, as AA:BB:... */
    val fingerprint: String
      get() = MessageDigest.getInstance("SHA-256").digest(certDer)
        .joinToString(":") { String.format("%02X", it.toInt() and 0xff) }

    fun privateKey(): PrivateKey =
      KeyFactory.getInstance("EC").generatePrivate(PKCS8EncodedKeySpec(keyPkcs8))

    fun sslContext(): SSLContext {
      val ks = KeyStore.getInstance(KeyStore.getDefaultType())
      ks.load(null, null)
      val pass = CharArray(0)
      ks.setKeyEntry("console", privateKey(), pass, arrayOf(x509))
      val kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm())
      kmf.init(ks, pass)
      val ctx = SSLContext.getInstance("TLS")
      ctx.init(kmf.keyManagers, null, SecureRandom())
      return ctx
    }

    /** True when the certificate names `ip` and is not near expiry. */
    fun covers(ip: String, nowMs: Long): Boolean {
      if (x509.notAfter.time - nowMs <= RENEW_BEFORE_MS) return false
      if (x509.notAfter.time - x509.notBefore.time > MAX_VALID_MS) return false
      val sans = x509.subjectAlternativeNames ?: return false
      return sans.any { (it[0] as Int) == 7 && it[1] == ip }
    }
  }

  fun make(hosts: List<String>, nowMs: Long = System.currentTimeMillis(), validDays: Long = VALID_DAYS): Cert {
    val gen = KeyPairGenerator.getInstance("EC")
    gen.initialize(ECGenParameterSpec("secp256r1"), SecureRandom())
    val kp = gen.generateKeyPair()
    val serial = ByteArray(16).also { SecureRandom().nextBytes(it) }
    serial[0] = ((serial[0].toInt() and 0x7f) or 0x01).toByte()
    val alg = seq(tlv(0x06, OID_ECDSA_SHA256))
    val name = seq(tlv(0x31, seq(tlv(0x06, OID_CN), tlv(0x0c, "WifiTalkie Phone".toByteArray()))))
    val alt = mutableListOf(tlv(0x82, "localhost".toByteArray()))
    val seen = mutableSetOf("localhost")
    for (h in listOf("127.0.0.1") + hosts) {
      if (!seen.add(h.lowercase())) continue
      ipBytes(h)?.let { alt.add(tlv(0x87, it)) }
    }
    val ext = tlv(
      0xa3,
      seq(
        seq(tlv(0x06, OID_BASIC_CONSTRAINTS), tlv(0x04, seq())),
        seq(tlv(0x06, OID_EXT_KEY_USAGE), tlv(0x04, seq(tlv(0x06, OID_SERVER_AUTH)))),
        seq(tlv(0x06, OID_SAN), tlv(0x04, seq(*alt.toTypedArray())))
      )
    )
    val day = 24L * 3600 * 1000
    val tbs = seq(
      tlv(0xa0, tlv(0x02, byteArrayOf(2))),
      tlv(0x02, serial),
      alg,
      name,
      seq(time(nowMs - day), time(nowMs + validDays * day)),
      name,
      kp.public.encoded,
      ext
    )
    val sig = Signature.getInstance("SHA256withECDSA").run {
      initSign(kp.private)
      update(tbs)
      sign()
    }
    val der = seq(tbs, alg, tlv(0x03, byteArrayOf(0) + sig))
    return Cert(kp.private.encoded, der)
  }

  /** Loads the saved certificate from `dir`, or makes and saves a new one. */
  fun loadOrMake(dir: File, ip: String, nowMs: Long = System.currentTimeMillis()): Cert {
    val keyFile = File(dir, "console-tls.key")
    val certFile = File(dir, "console-tls.crt")
    try {
      if (keyFile.isFile && certFile.isFile) {
        val c = Cert(keyFile.readBytes(), certFile.readBytes())
        if (c.covers(ip, nowMs)) return c
      }
    } catch (_: Exception) {
      // unreadable: make a new one
    }
    val c = make(listOf(ip), nowMs)
    dir.mkdirs()
    keyFile.writeBytes(c.keyPkcs8)
    certFile.writeBytes(c.certDer)
    return c
  }

  private fun ipBytes(ip: String): ByteArray? {
    val p = ip.split('.')
    if (p.size != 4) return null
    val n = p.map { it.toIntOrNull() ?: return null }
    if (n.any { it !in 0..255 }) return null
    return ByteArray(4) { n[it].toByte() }
  }

  private fun time(ms: Long): ByteArray {
    val c = Calendar.getInstance(TimeZone.getTimeZone("UTC")).apply { timeInMillis = ms }
    val y = c.get(Calendar.YEAR)
    val body = String.format(
      "%02d%02d%02d%02d%02dZ",
      c.get(Calendar.MONTH) + 1, c.get(Calendar.DAY_OF_MONTH),
      c.get(Calendar.HOUR_OF_DAY), c.get(Calendar.MINUTE), c.get(Calendar.SECOND)
    )
    return if (y < 2050) tlv(0x17, (String.format("%02d", y % 100) + body).toByteArray())
    else tlv(0x18, ("$y$body").toByteArray())
  }

  private fun len(n: Int): ByteArray {
    if (n < 0x80) return byteArrayOf(n.toByte())
    val b = BigInteger.valueOf(n.toLong()).toByteArray().dropWhile { it == 0.toByte() }
    return byteArrayOf((0x80 or b.size).toByte()) + b.toByteArray()
  }

  private fun tlv(tag: Int, vararg parts: ByteArray): ByteArray {
    val body = ByteArrayOutputStream().apply { parts.forEach { write(it) } }.toByteArray()
    return byteArrayOf(tag.toByte()) + len(body.size) + body
  }

  private fun seq(vararg parts: ByteArray) = tlv(0x30, *parts)
}
