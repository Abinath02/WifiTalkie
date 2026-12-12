package com.abinath.wifitalkie.wtengine.engine.core.floor

import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorAction
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorPacket
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorPriority
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolConstants
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolHelpers

object FloorReducer {
  /** [initialLocalFloorSeq]: last floorSeq this device may have used (ADR-037); 0 when unknown. */
  fun createInitialState(config: FloorConfig, initialLocalFloorSeq: Int = 0): FloorState {
    require(config.localShortId.size == ProtocolConstants.SENDER_SHORT_ID_BYTES) {
      "localShortId must be ${ProtocolConstants.SENDER_SHORT_ID_BYTES} bytes, got ${config.localShortId.size}"
    }
    return FloorState(
      status = FloorStatus.IDLE,
      holder = null,
      localFloorSeq = initialLocalFloorSeq and 0xFFFF,
      lastHeartbeatSentMs = null,
      peerLastFloorSeq = emptyMap(),
      config = config.copy(localShortId = config.localShortId.copyOf())
    )
  }

  /**
   * Pure per-room floor-control state machine reducer.
   * No timers, no System/Date clock, no I/O — time is injected via `nowMs` and driven by `Tick`.
   */
  fun reduce(state: FloorState, event: FloorEvent, nowMs: Long): FloorTransition = when (event) {
    is FloorEvent.PttDown -> handlePttDown(state, event.priority, nowMs)
    FloorEvent.PttUp -> handlePttUp(state)
    FloorEvent.Tick -> handleTick(state, nowMs)
    is FloorEvent.RxFloor -> handleRxFloor(state, event.packet, nowMs)
    is FloorEvent.RxVoice -> handleRxVoice(state, event.senderShortId, event.floorSeq, nowMs)
  }

  private fun nextLocalFloorSeq(current: Int): Int = (current + 1) and 0xFFFF

  private fun isStaleFloorSeq(record: PeerFloorSeqRecord?, incomingFloorSeq: Int): Boolean {
    if (record == null) {
      return false
    }
    val incoming = incomingFloorSeq and 0xFFFF
    if (ProtocolHelpers.isNewerU16(incoming, record.floorSeq)) {
      return false
    }
    if (incoming == record.floorSeq) {
      return record.ended
    }
    return true
  }

  private fun withPeerFloorSeq(
    peerLastFloorSeq: Map<String, PeerFloorSeqRecord>,
    shortIdHex: String,
    floorSeq: Int,
    ended: Boolean
  ): Map<String, PeerFloorSeqRecord> {
    val next = LinkedHashMap(peerLastFloorSeq)
    next[shortIdHex] = PeerFloorSeqRecord(floorSeq = floorSeq and 0xFFFF, ended = ended)
    return next
  }

  private fun doesChallengerWin(
    currentHolder: FloorHolder,
    challengerShortId: ByteArray,
    challengerPriority: Int,
    nowMs: Long,
    contentionWindowMs: Long
  ): Boolean {
    // Rule (d): Strictly higher priority always preempts, inside or outside contention window.
    if (challengerPriority > currentHolder.priority) {
      return true
    }
    if (challengerPriority < currentHolder.priority) {
      return false
    }
    // Rule (c) & (e): Equal priority only resolves inside contentionWindowMs; lower unsigned shortId wins.
    val withinWindow = (nowMs - currentHolder.startedMs) <= contentionWindowMs
    if (!withinWindow) {
      return false
    }
    return ProtocolHelpers.compareBytes(challengerShortId, currentHolder.shortId) < 0
  }

  private fun handlePttDown(
    state: FloorState,
    priorityOverride: Int?,
    nowMs: Long
  ): FloorTransition {
    val priority = priorityOverride ?: state.config.localPriority

    if (state.status == FloorStatus.TALKING) {
      return FloorTransition(state, emptyList())
    }

    val currentHolder = state.holder
    if (state.status == FloorStatus.RECEIVING && currentHolder != null) {
      // Rule (b): PTT_DOWN in RECEIVING -> EMIT_BUSY unless strictly higher priority preempts.
      if (priority <= currentHolder.priority) {
        return FloorTransition(
          state = state,
          effects = listOf(FloorEffect.EmitBusy(currentHolder.shortId.copyOf()))
        )
      }

      val floorSeq = nextLocalFloorSeq(state.localFloorSeq)
      val localShortId = state.config.localShortId.copyOf()
      return FloorTransition(
        state = state.copy(
          status = FloorStatus.TALKING,
          localFloorSeq = floorSeq,
          lastHeartbeatSentMs = nowMs,
          holder = FloorHolder(
            shortId = localShortId,
            priority = priority,
            floorSeq = floorSeq,
            lastHeardMs = nowMs,
            startedMs = nowMs
          )
        ),
        effects = listOf(
          FloorEffect.StopPlayback,
          FloorEffect.SendFloor(
            action = FloorAction.START,
            priority = priority,
            floorSeq = floorSeq,
            repeat = FloorTimingDefaults.FLOOR_START_STOP_REPEAT
          ),
          FloorEffect.StartCapture
        )
      )
    }

    // Rule (a): PTT_DOWN in IDLE -> TALKING immediately.
    val floorSeq = nextLocalFloorSeq(state.localFloorSeq)
    val localShortId = state.config.localShortId.copyOf()
    return FloorTransition(
      state = state.copy(
        status = FloorStatus.TALKING,
        localFloorSeq = floorSeq,
        lastHeartbeatSentMs = nowMs,
        holder = FloorHolder(
          shortId = localShortId,
          priority = priority,
          floorSeq = floorSeq,
          lastHeardMs = nowMs,
          startedMs = nowMs
        )
      ),
      effects = listOf(
        FloorEffect.SendFloor(
          action = FloorAction.START,
          priority = priority,
          floorSeq = floorSeq,
          repeat = FloorTimingDefaults.FLOOR_START_STOP_REPEAT
        ),
        FloorEffect.StartCapture
      )
    )
  }

  private fun handlePttUp(state: FloorState): FloorTransition {
    val holder = state.holder
    if (state.status != FloorStatus.TALKING || holder == null) {
      return FloorTransition(state, emptyList())
    }

    val floorSeq = holder.floorSeq ?: state.localFloorSeq
    return FloorTransition(
      state = state.copy(
        status = FloorStatus.IDLE,
        holder = null,
        lastHeartbeatSentMs = null
      ),
      effects = listOf(
        FloorEffect.StopCapture,
        FloorEffect.SendFloor(
          action = FloorAction.STOP,
          priority = holder.priority,
          floorSeq = floorSeq,
          repeat = FloorTimingDefaults.FLOOR_START_STOP_REPEAT
        ),
        FloorEffect.EmitIdle
      )
    )
  }

  private fun handleTick(state: FloorState, nowMs: Long): FloorTransition {
    val holder = state.holder
    if (state.status == FloorStatus.IDLE || holder == null) {
      return FloorTransition(state, emptyList())
    }

    if (state.status == FloorStatus.TALKING) {
      // Rule (g): TALKING >= maxTalkMs -> forced STOP.
      if (nowMs - holder.startedMs >= state.config.maxTalkMs) {
        val floorSeq = holder.floorSeq ?: state.localFloorSeq
        return FloorTransition(
          state = state.copy(
            status = FloorStatus.IDLE,
            holder = null,
            lastHeartbeatSentMs = null
          ),
          effects = listOf(
            FloorEffect.StopCapture,
            FloorEffect.SendFloor(
              action = FloorAction.STOP,
              priority = holder.priority,
              floorSeq = floorSeq,
              repeat = FloorTimingDefaults.FLOOR_START_STOP_REPEAT
            ),
            FloorEffect.EmitIdle
          )
        )
      }

      // Rule (a): While TALKING send HEARTBEAT every heartbeatIntervalMs.
      val lastSent = state.lastHeartbeatSentMs ?: holder.startedMs
      if (nowMs - lastSent >= state.config.heartbeatIntervalMs) {
        val floorSeq = holder.floorSeq ?: state.localFloorSeq
        return FloorTransition(
          state = state.copy(
            lastHeartbeatSentMs = nowMs,
            holder = holder.copy(lastHeardMs = nowMs)
          ),
          effects = listOf(
            FloorEffect.SendFloor(
              action = FloorAction.HEARTBEAT,
              priority = holder.priority,
              floorSeq = floorSeq,
              repeat = FloorTimingDefaults.FLOOR_HEARTBEAT_REPEAT
            )
          )
        )
      }

      return FloorTransition(state, emptyList())
    }

    // state.status == FloorStatus.RECEIVING
    // Rule (g): No heartbeat/voice for watchdogMs -> release to IDLE.
    if (nowMs - holder.lastHeardMs >= state.config.watchdogMs) {
      return FloorTransition(
        state = state.copy(
          status = FloorStatus.IDLE,
          holder = null
        ),
        effects = listOf(FloorEffect.StopPlayback, FloorEffect.EmitIdle)
      )
    }

    return FloorTransition(state, emptyList())
  }

  private fun handleRxFloorStart(
    state: FloorState,
    packet: FloorPacket,
    senderHex: String,
    nowMs: Long
  ): FloorTransition {
    val senderShortId = packet.header.senderShortId.copyOf()
    val currentHolder = state.holder

    if (state.status == FloorStatus.IDLE || currentHolder == null) {
      return FloorTransition(
        state = state.copy(
          status = FloorStatus.RECEIVING,
          lastHeartbeatSentMs = null,
          holder = FloorHolder(
            shortId = senderShortId,
            priority = packet.priority,
            floorSeq = packet.floorSeq,
            lastHeardMs = nowMs,
            startedMs = nowMs
          ),
          peerLastFloorSeq = withPeerFloorSeq(
            state.peerLastFloorSeq,
            senderHex,
            packet.floorSeq,
            ended = false
          )
        ),
        effects = listOf(FloorEffect.StartPlayback(senderShortId.copyOf()))
      )
    }

    // Same remote holder re-sending START (e.g. repeat: 3 duplicate, or newer burst after lost STOP).
    if (state.status == FloorStatus.RECEIVING && ProtocolHelpers.bytesEqual(currentHolder.shortId, senderShortId)) {
      val isNewBurst =
        currentHolder.floorSeq != null && ProtocolHelpers.isNewerU16(packet.floorSeq, currentHolder.floorSeq)
      return FloorTransition(
        state = state.copy(
          holder = currentHolder.copy(
            priority = packet.priority,
            floorSeq = packet.floorSeq,
            lastHeardMs = nowMs,
            startedMs = if (isNewBurst) nowMs else currentHolder.startedMs
          ),
          peerLastFloorSeq = withPeerFloorSeq(
            state.peerLastFloorSeq,
            senderHex,
            packet.floorSeq,
            ended = false
          )
        ),
        effects = emptyList()
      )
    }

    // Contention (Rule c) or preemption (Rule d) against current holder (TALKING or RECEIVING).
    val challengerWins = doesChallengerWin(
      currentHolder = currentHolder,
      challengerShortId = senderShortId,
      challengerPriority = packet.priority,
      nowMs = nowMs,
      contentionWindowMs = state.config.contentionWindowMs
    )
    if (!challengerWins) {
      return FloorTransition(state, emptyList())
    }

    val nextState = state.copy(
      status = FloorStatus.RECEIVING,
      lastHeartbeatSentMs = null,
      holder = FloorHolder(
        shortId = senderShortId,
        priority = packet.priority,
        floorSeq = packet.floorSeq,
        lastHeardMs = nowMs,
        startedMs = nowMs
      ),
      peerLastFloorSeq = withPeerFloorSeq(
        state.peerLastFloorSeq,
        senderHex,
        packet.floorSeq,
        ended = false
      )
    )

    if (state.status == FloorStatus.TALKING) {
      return FloorTransition(
        state = nextState,
        effects = listOf(
          FloorEffect.StopCapture,
          FloorEffect.EmitFloorLost(senderShortId.copyOf()),
          FloorEffect.StartPlayback(senderShortId.copyOf())
        )
      )
    }

    return FloorTransition(
      state = nextState,
      effects = listOf(
        FloorEffect.StopPlayback,
        FloorEffect.StartPlayback(senderShortId.copyOf())
      )
    )
  }

  private fun handleRxFloorHeartbeat(
    state: FloorState,
    packet: FloorPacket,
    senderHex: String,
    nowMs: Long
  ): FloorTransition {
    val senderShortId = packet.header.senderShortId.copyOf()
    val currentHolder = state.holder

    // Rule (f): Unknown holder heard while IDLE -> adopt as RECEIVING (late joiner).
    if (state.status == FloorStatus.IDLE || currentHolder == null) {
      return FloorTransition(
        state = state.copy(
          status = FloorStatus.RECEIVING,
          lastHeartbeatSentMs = null,
          holder = FloorHolder(
            shortId = senderShortId,
            priority = packet.priority,
            floorSeq = packet.floorSeq,
            lastHeardMs = nowMs,
            startedMs = nowMs
          ),
          peerLastFloorSeq = withPeerFloorSeq(
            state.peerLastFloorSeq,
            senderHex,
            packet.floorSeq,
            ended = false
          )
        ),
        effects = listOf(FloorEffect.StartPlayback(senderShortId.copyOf()))
      )
    }

    // Rule (f): HEARTBEAT from current holder refreshes lastHeardMs (and upgrades unknown floorSeq).
    if (state.status == FloorStatus.RECEIVING && ProtocolHelpers.bytesEqual(currentHolder.shortId, senderShortId)) {
      return FloorTransition(
        state = state.copy(
          holder = currentHolder.copy(
            priority = packet.priority,
            floorSeq = packet.floorSeq,
            lastHeardMs = nowMs
          ),
          peerLastFloorSeq = withPeerFloorSeq(
            state.peerLastFloorSeq,
            senderHex,
            packet.floorSeq,
            ended = false
          )
        ),
        effects = emptyList()
      )
    }

    return FloorTransition(state, emptyList())
  }

  private fun handleRxFloorStop(
    state: FloorState,
    packet: FloorPacket,
    senderHex: String
  ): FloorTransition {
    val currentHolder = state.holder
    // Rule (h): STOP from a non-holder is ignored.
    if (
      state.status != FloorStatus.RECEIVING ||
      currentHolder == null ||
      !ProtocolHelpers.bytesEqual(currentHolder.shortId, packet.header.senderShortId)
    ) {
      return FloorTransition(state, emptyList())
    }

    // Rule (h): STOP from current holder -> release to IDLE and mark burst ended.
    return FloorTransition(
      state = state.copy(
        status = FloorStatus.IDLE,
        holder = null,
        peerLastFloorSeq = withPeerFloorSeq(
          state.peerLastFloorSeq,
          senderHex,
          packet.floorSeq,
          ended = true
        )
      ),
      effects = listOf(FloorEffect.StopPlayback, FloorEffect.EmitIdle)
    )
  }

  private fun handleRxFloor(state: FloorState, packet: FloorPacket, nowMs: Long): FloorTransition {
    // Room isolation: floor reducer is per room.
    if (packet.header.roomId != state.config.roomId) {
      return FloorTransition(state, emptyList())
    }

    // Rule (h): Packets from our own shortId are ignored.
    if (ProtocolHelpers.bytesEqual(packet.header.senderShortId, state.config.localShortId)) {
      return FloorTransition(state, emptyList())
    }

    // Rule (h): Packets with a stale floorSeq are ignored.
    val senderHex = ProtocolHelpers.bytesToHex(packet.header.senderShortId)
    if (isStaleFloorSeq(state.peerLastFloorSeq[senderHex], packet.floorSeq)) {
      return FloorTransition(state, emptyList())
    }

    return when (packet.action) {
      FloorAction.START -> handleRxFloorStart(state, packet, senderHex, nowMs)
      FloorAction.HEARTBEAT -> handleRxFloorHeartbeat(state, packet, senderHex, nowMs)
      FloorAction.STOP -> handleRxFloorStop(state, packet, senderHex)
      else -> FloorTransition(state, emptyList())
    }
  }

  private fun handleRxVoice(
    state: FloorState,
    senderShortId: ByteArray,
    floorSeq: Int?,
    nowMs: Long
  ): FloorTransition {
    // Rule (h): Packets from our own shortId are ignored.
    if (ProtocolHelpers.bytesEqual(senderShortId, state.config.localShortId)) {
      return FloorTransition(state, emptyList())
    }

    val senderHex = ProtocolHelpers.bytesToHex(senderShortId)
    if (floorSeq != null && isStaleFloorSeq(state.peerLastFloorSeq[senderHex], floorSeq)) {
      return FloorTransition(state, emptyList())
    }

    val currentHolder = state.holder

    // Rule (f): Unknown holder heard while IDLE -> adopt as RECEIVING (late joiner).
    if (state.status == FloorStatus.IDLE || currentHolder == null) {
      // Prevent ghost-holder re-adoption after explicit STOP when RX_VOICE carries no floorSeq.
      if (floorSeq == null && state.peerLastFloorSeq[senderHex]?.ended == true) {
        return FloorTransition(state, emptyList())
      }

      val holderId = senderShortId.copyOf()
      val nextPeerSeq = if (floorSeq != null) {
        withPeerFloorSeq(state.peerLastFloorSeq, senderHex, floorSeq, ended = false)
      } else {
        state.peerLastFloorSeq
      }

      return FloorTransition(
        state = state.copy(
          status = FloorStatus.RECEIVING,
          lastHeartbeatSentMs = null,
          holder = FloorHolder(
            shortId = holderId,
            priority = FloorPriority.NORMAL,
            floorSeq = floorSeq?.and(0xFFFF),
            lastHeardMs = nowMs,
            startedMs = nowMs
          ),
          peerLastFloorSeq = nextPeerSeq
        ),
        effects = listOf(FloorEffect.StartPlayback(holderId.copyOf()))
      )
    }

    // Rule (f): RX_VOICE from current holder refreshes lastHeardMs.
    if (state.status == FloorStatus.RECEIVING && ProtocolHelpers.bytesEqual(currentHolder.shortId, senderShortId)) {
      val nextPeerSeq = if (floorSeq != null) {
        withPeerFloorSeq(state.peerLastFloorSeq, senderHex, floorSeq, ended = false)
      } else {
        state.peerLastFloorSeq
      }

      return FloorTransition(
        state = state.copy(
          holder = currentHolder.copy(
            floorSeq = floorSeq?.and(0xFFFF) ?: currentHolder.floorSeq,
            lastHeardMs = nowMs
          ),
          peerLastFloorSeq = nextPeerSeq
        ),
        effects = emptyList()
      )
    }

    return FloorTransition(state, emptyList())
  }
}
