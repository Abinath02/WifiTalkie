package com.abinath.wifitalkie.wtengine.engine.core.floor

import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorPacket
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorPriority

object FloorTimingDefaults {
  const val HEARTBEAT_INTERVAL_MS: Long = 500L
  const val WATCHDOG_MS: Long = 1500L
  const val CONTENTION_WINDOW_MS: Long = 200L
  const val MAX_TALK_MS: Long = 60000L

  const val FLOOR_START_STOP_REPEAT: Int = 3
  const val FLOOR_HEARTBEAT_REPEAT: Int = 1
  const val DEFAULT_LOCAL_PRIORITY: Int = FloorPriority.NORMAL
}

data class FloorConfig(
  val roomId: Long,
  val localShortId: ByteArray,
  val localPriority: Int = FloorTimingDefaults.DEFAULT_LOCAL_PRIORITY,
  val heartbeatIntervalMs: Long = FloorTimingDefaults.HEARTBEAT_INTERVAL_MS,
  val watchdogMs: Long = FloorTimingDefaults.WATCHDOG_MS,
  val contentionWindowMs: Long = FloorTimingDefaults.CONTENTION_WINDOW_MS,
  val maxTalkMs: Long = FloorTimingDefaults.MAX_TALK_MS
) {
  override fun equals(other: Any?): Boolean {
    if (this === other) return true
    if (other !is FloorConfig) return false
    return roomId == other.roomId &&
      localShortId.contentEquals(other.localShortId) &&
      localPriority == other.localPriority &&
      heartbeatIntervalMs == other.heartbeatIntervalMs &&
      watchdogMs == other.watchdogMs &&
      contentionWindowMs == other.contentionWindowMs &&
      maxTalkMs == other.maxTalkMs
  }

  override fun hashCode(): Int {
    var result = roomId.hashCode()
    result = 31 * result + localShortId.contentHashCode()
    result = 31 * result + localPriority
    result = 31 * result + heartbeatIntervalMs.hashCode()
    result = 31 * result + watchdogMs.hashCode()
    result = 31 * result + contentionWindowMs.hashCode()
    result = 31 * result + maxTalkMs.hashCode()
    return result
  }
}

enum class FloorStatus {
  IDLE,
  TALKING,
  RECEIVING
}

data class FloorHolder(
  val shortId: ByteArray,
  val priority: Int,
  val floorSeq: Int?,
  val lastHeardMs: Long,
  val startedMs: Long
) {
  override fun equals(other: Any?): Boolean {
    if (this === other) return true
    if (other !is FloorHolder) return false
    return shortId.contentEquals(other.shortId) &&
      priority == other.priority &&
      floorSeq == other.floorSeq &&
      lastHeardMs == other.lastHeardMs &&
      startedMs == other.startedMs
  }

  override fun hashCode(): Int {
    var result = shortId.contentHashCode()
    result = 31 * result + priority
    result = 31 * result + (floorSeq ?: 0)
    result = 31 * result + lastHeardMs.hashCode()
    result = 31 * result + startedMs.hashCode()
    return result
  }
}

data class PeerFloorSeqRecord(
  val floorSeq: Int,
  val ended: Boolean
)

data class FloorState(
  val status: FloorStatus,
  val holder: FloorHolder?,
  val localFloorSeq: Int,
  val lastHeartbeatSentMs: Long?,
  val peerLastFloorSeq: Map<String, PeerFloorSeqRecord>,
  val config: FloorConfig
)

sealed class FloorEvent {
  data class PttDown(val priority: Int? = null) : FloorEvent()
  data object PttUp : FloorEvent()
  data class RxFloor(val packet: FloorPacket) : FloorEvent()
  data class RxVoice(val senderShortId: ByteArray, val floorSeq: Int? = null) : FloorEvent() {
    override fun equals(other: Any?): Boolean {
      if (this === other) return true
      if (other !is RxVoice) return false
      return senderShortId.contentEquals(other.senderShortId) && floorSeq == other.floorSeq
    }

    override fun hashCode(): Int {
      var result = senderShortId.contentHashCode()
      result = 31 * result + (floorSeq ?: 0)
      return result
    }
  }
  data object Tick : FloorEvent()
}

sealed class FloorEffect {
  data class SendFloor(
    val action: Int,
    val priority: Int,
    val floorSeq: Int,
    val repeat: Int
  ) : FloorEffect()

  data object StartCapture : FloorEffect()
  data object StopCapture : FloorEffect()

  data class StartPlayback(val holder: ByteArray) : FloorEffect() {
    override fun equals(other: Any?): Boolean {
      if (this === other) return true
      if (other !is StartPlayback) return false
      return holder.contentEquals(other.holder)
    }

    override fun hashCode(): Int = holder.contentHashCode()
  }

  data object StopPlayback : FloorEffect()

  data class EmitBusy(val holder: ByteArray) : FloorEffect() {
    override fun equals(other: Any?): Boolean {
      if (this === other) return true
      if (other !is EmitBusy) return false
      return holder.contentEquals(other.holder)
    }

    override fun hashCode(): Int = holder.contentHashCode()
  }

  data class EmitFloorLost(val winner: ByteArray) : FloorEffect() {
    override fun equals(other: Any?): Boolean {
      if (this === other) return true
      if (other !is EmitFloorLost) return false
      return winner.contentEquals(other.winner)
    }

    override fun hashCode(): Int = winner.contentHashCode()
  }

  data object EmitIdle : FloorEffect()
}

data class FloorTransition(
  val state: FloorState,
  val effects: List<FloorEffect>
)
