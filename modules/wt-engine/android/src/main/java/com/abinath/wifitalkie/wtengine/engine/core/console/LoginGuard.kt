package com.abinath.wifitalkie.wtengine.engine.core.console

/**
 * Limits console PIN guesses on a phone serving the console (ADR-053), same rules as the laptop
 * hub (ADR-051, hub/src/http/loginGuard.ts):
 *
 * - Per address: 5 wrong PINs in a minute blocks that address until the minute has passed.
 * - Whole phone: every 10th wrong PIN (from any address but the phone itself) locks the login for
 *   everyone except loopback, 1 min the first time and doubling up to 1 h.
 *
 * Memory only: the PIN is new each time the console starts, so the count starts over with it.
 */
class LoginGuard(private val now: () -> Long = System::currentTimeMillis) {
  companion object {
    const val ADDRESS_WINDOW_MS = 60_000L
    const val ADDRESS_MAX_FAILS = 5
    const val GLOBAL_STEP = 10
    const val GLOBAL_FIRST_LOCK_MS = 60_000L
    const val GLOBAL_MAX_LOCK_MS = 60 * 60_000L
    private const val ADDRESS_FORGET_MS = 10 * 60_000L
    private const val MAX_ADDRESSES = 4096

    fun isLoopback(address: String?): Boolean {
      if (address == null) return false
      return address == "::1" || address == "0:0:0:0:0:0:0:1" ||
        address.startsWith("127.") || address.startsWith("::ffff:127.")
    }

    /** Loopback, private LAN, link-local, CGNAT (100.64/10) or IPv6 ULA / link-local. */
    fun isLocalAddress(address: String?): Boolean {
      if (address == null) return false
      if (isLoopback(address)) return true
      val v4 = if (address.startsWith("::ffff:")) address.substring(7) else address
      val p = v4.split('.')
      if (p.size == 4) {
        val n = p.map { it.toIntOrNull() ?: -1 }
        if (n.all { it in 0..255 }) {
          return n[0] == 10 ||
            (n[0] == 172 && n[1] in 16..31) ||
            (n[0] == 192 && n[1] == 168) ||
            (n[0] == 169 && n[1] == 254) ||
            (n[0] == 100 && n[1] in 64..127)
        }
      }
      val lower = address.lowercase()
      return Regex("^f[cd][0-9a-f]{2}:").containsMatchIn(lower) ||
        Regex("^fe[89ab][0-9a-f]:").containsMatchIn(lower)
    }
  }

  sealed class Verdict {
    object Ok : Verdict()
    data class Blocked(val scope: String, val retryAfterMs: Long) : Verdict()
  }

  data class FailResult(val totalFails: Int, val lockedForMs: Long?)

  private val perAddress = LinkedHashMap<String, MutableList<Long>>()
  private var totalFails = 0
  private var lockedUntil = 0L

  @Synchronized
  fun check(address: String?): Verdict {
    val t = now()
    val recent = recent(address ?: "?", t)
    if (recent.size >= ADDRESS_MAX_FAILS) {
      return Verdict.Blocked("address", recent[0] + ADDRESS_WINDOW_MS - t)
    }
    if (!isLoopback(address) && t < lockedUntil) {
      return Verdict.Blocked("hub", lockedUntil - t)
    }
    return Verdict.Ok
  }

  @Synchronized
  fun fail(address: String?): FailResult {
    val t = now()
    val key = address ?: "?"
    val recent = recent(key, t)
    recent.add(t)
    perAddress[key] = recent
    prune(t)
    if (isLoopback(address)) return FailResult(totalFails, null)
    totalFails += 1
    if (totalFails % GLOBAL_STEP != 0) return FailResult(totalFails, null)
    val k = totalFails / GLOBAL_STEP - 1
    val ms = minOf(GLOBAL_FIRST_LOCK_MS shl minOf(k, 30), GLOBAL_MAX_LOCK_MS)
    lockedUntil = t + ms
    return FailResult(totalFails, ms)
  }

  private fun recent(key: String, t: Long): MutableList<Long> =
    (perAddress[key] ?: mutableListOf()).filter { t - it < ADDRESS_WINDOW_MS }.toMutableList()

  private fun prune(t: Long) {
    if (perAddress.size <= MAX_ADDRESSES) return
    val it = perAddress.entries.iterator()
    while (it.hasNext()) {
      val e = it.next()
      if (t - e.value.last() > ADDRESS_FORGET_MS) it.remove()
    }
    val it2 = perAddress.keys.iterator()
    while (perAddress.size > MAX_ADDRESSES / 2 && it2.hasNext()) {
      it2.next()
      it2.remove()
    }
  }
}
