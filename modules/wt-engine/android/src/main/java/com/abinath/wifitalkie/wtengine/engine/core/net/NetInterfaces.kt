package com.abinath.wifitalkie.wtengine.engine.core.net

/**
 * Pure monotonic/wall clock injected into engine.core.net.
 * Never calls System.currentTimeMillis() or System.nanoTime() inside engine.core.
 */
fun interface EngineClock {
  fun nowMs(): Long
}

/**
 * Pure randomness source injected into engine.core.net.
 * Production uses SecureRandom in engine.android; tests use a deterministic seeded PRNG.
 */
fun interface EngineRandom {
  fun bytes(n: Int): ByteArray
}

sealed class UdpSendResult {
  data object Ok : UdpSendResult()
  data class Err(val reason: String) : UdpSendResult()
}

/**
 * Abstract UDP datagram sender injected into EngineCore.
 * Production wraps DatagramSocket in engine.android; tests use SimNetwork.
 */
fun interface UdpOut {
  fun send(ip: String, port: Int, bytes: ByteArray): UdpSendResult
}
