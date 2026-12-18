package com.abinath.wifitalkie.wtengine.engine.core.console

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LoginGuardTest {
  @Test
  fun perAddressLimitAndWholePhoneLock() {
    var now = 0L
    val g = LoginGuard { now }
    repeat(5) { g.fail("192.168.1.5") }
    val v = g.check("192.168.1.5")
    assertTrue(v is LoginGuard.Verdict.Blocked && v.scope == "address")
    assertEquals(LoginGuard.Verdict.Ok, g.check("192.168.1.6"))
    var lock: Long? = null
    for (i in 1..5) lock = g.fail("192.168.1.${10 + i}").lockedForMs
    assertEquals(60_000L, lock)
    val hub = g.check("192.168.1.99")
    assertTrue(hub is LoginGuard.Verdict.Blocked && hub.scope == "hub")
    assertEquals(LoginGuard.Verdict.Ok, g.check("127.0.0.1"))
    now += 61_000
    assertEquals(LoginGuard.Verdict.Ok, g.check("192.168.1.99"))
    repeat(10) { g.fail("10.0.0.${it + 1}") }
    val second = g.check("10.0.0.50") as LoginGuard.Verdict.Blocked
    assertEquals(120_000L, second.retryAfterMs)
  }

  @Test
  fun localAddresses() {
    for (a in listOf("127.0.0.1", "::1", "10.1.2.3", "172.20.10.6", "192.168.0.9", "169.254.1.1", "100.64.0.1", "fd12:3456::1", "fe80::1"))
      assertTrue(a, LoginGuard.isLocalAddress(a))
    for (a in listOf(null, "8.8.8.8", "172.32.0.1", "100.128.0.1", "2001:db8::1"))
      assertFalse(a.toString(), LoginGuard.isLocalAddress(a))
  }
}
