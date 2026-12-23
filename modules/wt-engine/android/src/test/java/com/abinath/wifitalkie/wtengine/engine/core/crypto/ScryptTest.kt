package com.abinath.wifitalkie.wtengine.engine.core.crypto

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** Vectors from RFC 7914 section 12, and one computed with Node.js (OpenSSL). */
class ScryptTest {
  private fun hex(b: ByteArray?) = b!!.joinToString("") { "%02x".format(it) }

  @Test
  fun rfc7914Vectors() {
    assertEquals(
      "fdbabe1c9d3472007856e7190d01e9fe7c6ad7cbc8237830e77376634b373162" +
        "2eaf30d92e22a3886ff109279d9830dac727afb94a83ee6d8360cbdfa2cc0640",
      hex(Scrypt.derive("password".toByteArray(), "NaCl".toByteArray(), 10, 8, 16, 64))
    )
    assertEquals(
      "7023bdcb3afd7348461c06cd81fd38ebfda8fbba904f8e3ea9b543f6545da1f2" +
        "d5432955613f0fcf62d49705242a9af9e61e85dc0d651e40dfcf017b45575887",
      hex(Scrypt.derive("pleaseletmein".toByteArray(), "SodiumChloride".toByteArray(), 14, 8, 1, 64))
    )
  }

  @Test
  fun loginParameters() {
    assertEquals(
      "b4a65d2109733aa88581e809612822e1388e1969fc0075329dcb7a4cccc84495",
      hex(Scrypt.derive("tiger-4821-பாஸ்".toByteArray(), ByteArray(16) { it.toByte() }, 15, 8, 1, 32))
    )
  }

  @Test
  fun refusesParametersOutOfRange() {
    val p = ByteArray(8)
    assertNull(Scrypt.derive(p, p, 0, 8, 1, 32))
    assertNull(Scrypt.derive(p, p, 18, 8, 1, 32))
    assertNull(Scrypt.derive(p, p, 17, 16, 1, 32))
    assertNull(Scrypt.derive(p, p, 15, 0, 1, 32))
    assertNull(Scrypt.derive(p, p, 15, 8, 0, 32))
    assertNull(Scrypt.derive(p, p, 15, 8, 1, 0))
  }
}
