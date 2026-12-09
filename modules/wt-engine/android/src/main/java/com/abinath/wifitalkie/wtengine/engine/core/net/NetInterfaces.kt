package com.abinath.wifitalkie.wtengine.engine.core.net

import com.abinath.wifitalkie.wtengine.engine.core.crypto.PacketCrypto
import com.abinath.wifitalkie.wtengine.engine.core.crypto.SubkeyCache
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolPacket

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

/**
 * Wrappable packet-seal seam for invariant instrumentation in tests.
 * Defaults to PacketCrypto.sealPacket.
 */
fun interface PacketSealer {
  fun seal(packet: ProtocolPacket, roomKey: ByteArray, subkeyCache: SubkeyCache): ByteArray

  companion object {
    val DEFAULT: PacketSealer = PacketSealer { packet, roomKey, subkeyCache ->
      PacketCrypto.sealPacket(packet, roomKey, subkeyCache)
    }
  }
}

data class EngineStatsSnapshot(
  val rxOk: Long,
  val rxDropped: Map<String, Long>,
  val txVoicePackets: Long,
  val txFloorPackets: Long,
  val txDatagramsSent: Long,
  val txSendErrors: Long,
  val txNoKeyDrops: Long,
  val addressMismatches: Long,
  val sessionRotations: Long,
  val peerCount: Int,
  val replayTableSize: Int,
  val subkeyCacheSize: Int
)

/**
 * Typed outbound events and audio-layer effects emitted by EngineCore.
 */
sealed class EngineSinkEvent {
  data class StartCapture(val roomId: Long) : EngineSinkEvent()
  data class StopCapture(val roomId: Long) : EngineSinkEvent()
  data class StartPlayback(val roomId: Long, val holderShortId: ByteArray) : EngineSinkEvent() {
    override fun equals(other: Any?): Boolean {
      if (this === other) return true
      if (other !is StartPlayback) return false
      return roomId == other.roomId && holderShortId.contentEquals(other.holderShortId)
    }

    override fun hashCode(): Int = 31 * roomId.hashCode() + holderShortId.contentHashCode()
  }

  data class StopPlayback(val roomId: Long) : EngineSinkEvent()

  data class Busy(val roomId: Long, val holderShortId: ByteArray) : EngineSinkEvent() {
    override fun equals(other: Any?): Boolean {
      if (this === other) return true
      if (other !is Busy) return false
      return roomId == other.roomId && holderShortId.contentEquals(other.holderShortId)
    }

    override fun hashCode(): Int = 31 * roomId.hashCode() + holderShortId.contentHashCode()
  }

  data class FloorLost(val roomId: Long, val winnerShortId: ByteArray) : EngineSinkEvent() {
    override fun equals(other: Any?): Boolean {
      if (this === other) return true
      if (other !is FloorLost) return false
      return roomId == other.roomId && winnerShortId.contentEquals(other.winnerShortId)
    }

    override fun hashCode(): Int = 31 * roomId.hashCode() + winnerShortId.contentHashCode()
  }

  data class Idle(val roomId: Long) : EngineSinkEvent()

  data class VoicePayload(
    val roomId: Long,
    val holderShortId: ByteArray,
    val seq: Long,
    val timestamp: Long,
    val bytes: ByteArray
  ) : EngineSinkEvent() {
    override fun equals(other: Any?): Boolean {
      if (this === other) return true
      if (other !is VoicePayload) return false
      return roomId == other.roomId &&
        holderShortId.contentEquals(other.holderShortId) &&
        seq == other.seq &&
        timestamp == other.timestamp &&
        bytes.contentEquals(other.bytes)
    }

    override fun hashCode(): Int {
      var res = roomId.hashCode()
      res = 31 * res + holderShortId.contentHashCode()
      res = 31 * res + seq.hashCode()
      res = 31 * res + timestamp.hashCode()
      res = 31 * res + bytes.contentHashCode()
      return res
    }
  }

  data class PeerChanged(val peers: List<PeerEntry>) : EngineSinkEvent()
  data class Stat(val snapshot: EngineStatsSnapshot) : EngineSinkEvent()
}

fun interface EngineSink {
  fun onEvent(event: EngineSinkEvent)
}
