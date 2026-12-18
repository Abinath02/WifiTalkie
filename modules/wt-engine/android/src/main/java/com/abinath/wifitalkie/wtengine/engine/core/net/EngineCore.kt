package com.abinath.wifitalkie.wtengine.engine.core.net

import com.abinath.wifitalkie.wtengine.engine.core.crypto.OpenPacketOptions
import com.abinath.wifitalkie.wtengine.engine.core.crypto.OpenPacketResult
import com.abinath.wifitalkie.wtengine.engine.core.crypto.PacketCrypto
import com.abinath.wifitalkie.wtengine.engine.core.crypto.ReplayWindowTable
import com.abinath.wifitalkie.wtengine.engine.core.crypto.RoomKeyring
import com.abinath.wifitalkie.wtengine.engine.core.crypto.SubkeyCache
import com.abinath.wifitalkie.wtengine.engine.core.floor.FloorConfig
import com.abinath.wifitalkie.wtengine.engine.core.floor.FloorEffect
import com.abinath.wifitalkie.wtengine.engine.core.floor.FloorEvent
import com.abinath.wifitalkie.wtengine.engine.core.floor.FloorReducer
import com.abinath.wifitalkie.wtengine.engine.core.floor.FloorSeqStore
import com.abinath.wifitalkie.wtengine.engine.core.floor.FloorState
import com.abinath.wifitalkie.wtengine.engine.core.floor.FloorStatus
import com.abinath.wifitalkie.wtengine.engine.core.floor.FloorTimingDefaults
import com.abinath.wifitalkie.wtengine.engine.core.protocol.AudioCodec
import com.abinath.wifitalkie.wtengine.engine.core.protocol.CommonHeader
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorAction
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorPacket
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorPriority
import com.abinath.wifitalkie.wtengine.engine.core.protocol.PacketFlags
import com.abinath.wifitalkie.wtengine.engine.core.protocol.PacketType
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolConstants
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolHelpers
import com.abinath.wifitalkie.wtengine.engine.core.protocol.VoicePacket

/**
 * Pure, single-threaded network core combining:
 * - RoomKeyring + PacketCrypto (allowPlaintext = false) + bounded SubkeyCache (512) + ReplayWindowTable (1,024)
 * - Per-room FloorReducer state machines
 * - Bounded PeerTable (cap 64) with unicast fan-out
 * - Sender sessionId / seq / timestamp management with automatic rotation at 0xFFFFFFF0
 * - Battery-friendly nextTickDelayMs (null when all rooms IDLE, <= 50 ms when active)
 *
 * No android.*, no java.net.*, no threads, no timers, no system clock.
 */
class EngineCore(
  private val udpOut: UdpOut,
  private val clock: EngineClock,
  private val random: EngineRandom,
  private val sink: EngineSink,
  private val sealer: PacketSealer = PacketSealer.DEFAULT,
  private val peerTtlMs: Long = PeerTable.DEFAULT_PEER_TTL_MS,
  private val maxPeers: Int = PeerTable.MAX_PEERS,
  subkeyCacheMaxEntries: Int = 512,
  replayTableMaxEntries: Int = 1024,
  /** Keeps the local floorSeq increasing across engine restarts (ADR-037). */
  private val floorSeqStore: FloorSeqStore? = null
) {
  companion object {
    const val MAX_ACTIVE_TICK_DELAY_MS: Long = 50L
    const val DROP_NO_LOCAL_IDENTITY: String = "NO_LOCAL_IDENTITY"
    const val DROP_VOICE_NOT_HOLDER: String = "VOICE_NOT_HOLDER"
    const val DROP_INTERNAL_ERROR: String = "INTERNAL_ERROR"
    /** A tunnelled copy of this device's own packet came back (ADR-052). */
    const val DROP_OWN_PACKET: String = "OWN_PACKET"
    /** Source of datagrams that arrived on the LAN socket (anything else is a hub link id). */
    const val SOURCE_LAN: String = "lan"

    const val VOICE_DROP_AFTER_STOP: String = "after_stop"
    const val VOICE_DROP_NOT_HOLDER_YET: String = "not_holder_yet"
    const val VOICE_DROP_SELF_ECHO: String = "self_echo"
    const val VOICE_DROP_OTHER_NOT_HOLDER: String = "other_not_holder"
  }

  private val keyring = RoomKeyring()
  private val subkeyCache = SubkeyCache(maxEntries = subkeyCacheMaxEntries)
  private val replayTable = ReplayWindowTable(maxEntries = replayTableMaxEntries)
  private val openOptions = OpenPacketOptions(
    allowPlaintext = false,
    replayTable = replayTable,
    subkeyCache = subkeyCache
  )

  private var localPeerId: ByteArray? = null
  private var localShortId: ByteArray? = null
  private var defaultPriority: Int = FloorPriority.NORMAL
  private var peerTable: PeerTable? = null

  private var sessionId: Long = drawRandomU32()
  private val txSeqByStream = HashMap<Pair<Long, Int>, Long>()
  private val voiceTimestampByRoom = HashMap<Long, Long>()
  private val floorStates = LinkedHashMap<Long, FloorState>()
  private val voiceRxStats = VoiceRxStatsTracker()
  private val voiceRxAccounting = VoiceRxAccountingTracker()

  // Stats
  private var rxOk: Long = 0L
  private val rxDropped = LinkedHashMap<String, Long>()
  private var txVoicePackets: Long = 0L
  private var txFloorPackets: Long = 0L
  private var txDatagramsSent: Long = 0L
  private var txSendErrors: Long = 0L
  private var txNoKeyDrops: Long = 0L
  private var fallbackAddressMismatches: Long = 0L
  private var sessionRotations: Long = 0L

  /**
   * Phone hub bridge (ADR-052): called with every packet this core accepted as fresh and
   * authentic (`source` = [SOURCE_LAN] or the hub link id it was tunnelled on) and every packet
   * it sealed and sent itself (`source` = null, once per packet, not per repeat).
   */
  var packetTap: ((bytes: ByteArray, type: Int, source: String?) -> Unit)? = null

  init {
    keyring.onEvict { roomId, keyEpoch ->
      subkeyCache.evictRoomEpoch(roomId, keyEpoch)
    }
  }

  fun setLocalIdentity(
    peerId: ByteArray,
    shortId: ByteArray,
    defaultPriority: Int = FloorPriority.NORMAL,
    teamId: ByteArray? = null
  ) {
    require(peerId.size == DiscoveryCodec.PEER_ID_BYTES) {
      "peerId must be ${DiscoveryCodec.PEER_ID_BYTES} bytes, got ${peerId.size}"
    }
    require(shortId.size == ProtocolConstants.SENDER_SHORT_ID_BYTES) {
      "shortId must be ${ProtocolConstants.SENDER_SHORT_ID_BYTES} bytes, got ${shortId.size}"
    }
    require(defaultPriority in FloorPriority.NORMAL..FloorPriority.EMERGENCY) {
      "Invalid defaultPriority: $defaultPriority"
    }

    val prevPeerIdHex = localPeerId?.let { ProtocolHelpers.bytesToHex(it) }
    val prevShortId = localShortId
    localPeerId = peerId.copyOf()
    localShortId = shortId.copyOf()
    this.defaultPriority = defaultPriority

    val peerIdHex = ProtocolHelpers.bytesToHex(peerId)
    val teamTagHex = if (teamId != null) {
      DiscoveryCodec.computeTeamTagHex(teamId)
    } else {
      "0000000000000000"
    }
    val existingTable = peerTable
    if (
      existingTable == null ||
      prevPeerIdHex != peerIdHex ||
      existingTable.localTeamTagHex != teamTagHex
    ) {
      peerTable = PeerTable(
        localTeamTagHex = teamTagHex,
        localPeerIdHex = peerIdHex,
        peerTtlMs = peerTtlMs,
        maxPeers = maxPeers
      )
    }

    if (prevShortId != null && !ProtocolHelpers.bytesEqual(prevShortId, shortId)) {
      floorStates.clear()
    } else {
      for ((roomId, state) in floorStates.entries.toList()) {
        floorStates[roomId] = state.copy(
          config = state.config.copy(
            localShortId = shortId.copyOf(),
            localPriority = defaultPriority
          )
        )
      }
    }
  }

  fun setRoomKey(roomId: Long, keyEpoch: Int, key: ByteArray) {
    keyring.setKey(roomId, keyEpoch, key)
    if (localShortId != null) {
      getOrCreateRoomState(roomId)
    }
  }

  fun removeRoomKey(roomId: Long, keyEpoch: Int? = null): Boolean {
    return if (keyEpoch != null) {
      keyring.removeKey(roomId, keyEpoch)
    } else {
      keyring.removeRoom(roomId)
    }
  }

  fun onPeerDiscovered(
    record: DiscoveryRecord,
    ip: String,
    nowMs: Long = clock.nowMs(),
    nsdPresent: Boolean = false
  ): PeerUpsertResult {
    val table = peerTable ?: return PeerUpsertResult.IgnoredForeignTeam
    val res = table.upsertDiscovered(record, ip, nowMs, nsdPresent = nsdPresent)
    if (res is PeerUpsertResult.Added || (res is PeerUpsertResult.Updated && res.addressChanged)) {
      emitSinkSafe(EngineSinkEvent.PeerChanged(table.snapshot()))
    }
    return res
  }

  fun onPeerNsdLost(peerIdHex: String, nowMs: Long = clock.nowMs()): Boolean {
    val table = peerTable ?: return false
    val updated = table.markNsdLost(peerIdHex, nowMs)
    if (updated) {
      emitSinkSafe(EngineSinkEvent.PeerChanged(table.snapshot()))
    }
    return updated
  }

  fun setPeerLinkOpen(
    peerIdHex: String,
    open: Boolean,
    nowMs: Long = clock.nowMs(),
    clearNsdOnClose: Boolean = false
  ): Boolean {
    val table = peerTable ?: return false
    val updated = table.markLinkOpen(peerIdHex, open, nowMs, clearNsdOnClose = clearNsdOnClose)
    if (updated) {
      emitSinkSafe(EngineSinkEvent.PeerChanged(table.snapshot()))
    }
    return updated
  }

  fun onNetworkChanged(): List<PeerEntry> {
    val table = peerTable ?: return emptyList()
    val dropped = table.onNetworkChanged()
    if (dropped.isNotEmpty()) {
      emitSinkSafe(EngineSinkEvent.PeerChanged(emptyList()))
    }
    return dropped
  }

  fun getPeer(peerIdHex: String): PeerEntry? = peerTable?.get(peerIdHex)

  fun markPeerAuthenticated(peerIdHex: String, authenticated: Boolean = true): Boolean {
    val table = peerTable ?: return false
    val updated = table.markAuthenticated(peerIdHex, authenticated)
    if (updated) {
      emitSinkSafe(EngineSinkEvent.PeerChanged(table.snapshot()))
    }
    return updated
  }

  /**
   * Processes one incoming UDP datagram. Never throws.
   */
  fun onDatagram(
    srcIp: String,
    srcPort: Int,
    bytes: ByteArray,
    nowMs: Long = clock.nowMs(),
    source: String = SOURCE_LAN
  ) {
    try {
      val localId = localShortId
      if (localId == null) {
        incrementDropped(DROP_NO_LOCAL_IDENTITY)
        return
      }
      val tunnelled = source != SOURCE_LAN
      if (tunnelled && isOwnPacket(bytes, localId)) {
        incrementDropped(DROP_OWN_PACKET)
        return
      }

      val opened = PacketCrypto.openPacket(bytes, keyring, openOptions)
      if (opened is OpenPacketResult.Err) {
        incrementDropped(opened.reason.name)
        if (isVoiceHeaderPacket(bytes)) {
          voiceRxAccounting.recordDrop(opened.reason.name)
        }
        return
      }

      val packet = (opened as OpenPacketResult.Ok).packet
      rxOk += 1L

      val senderShortHex = ProtocolHelpers.bytesToHex(packet.header.senderShortId)
      val table = peerTable
      if (tunnelled) {
        // Tunnelled packets come from the hub link, not the author's address: nothing to check.
      } else if (table != null) {
        table.verifySourceAddress(senderShortHex, srcIp, srcPort, nowMs)
      } else {
        fallbackAddressMismatches += 1L
      }
      emitTap(bytes, if (packet is FloorPacket) PacketType.FLOOR else PacketType.VOICE, source)

      val roomId = packet.header.roomId
      val roomState = getOrCreateRoomState(roomId)

      when (packet) {
        is FloorPacket -> {
          val transition = FloorReducer.reduce(roomState, FloorEvent.RxFloor(packet), nowMs)
          floorStates[roomId] = transition.state
          dispatchFloorEffects(roomId, transition.effects, nowMs)
        }

        is VoicePacket -> {
          voiceRxAccounting.recordAuthenticatedReceived()
          val transition = FloorReducer.reduce(
            roomState,
            FloorEvent.RxVoice(senderShortId = packet.header.senderShortId, floorSeq = null),
            nowMs
          )
          floorStates[roomId] = transition.state
          dispatchFloorEffects(roomId, transition.effects, nowMs)

          val after = transition.state
          if (
            after.status == FloorStatus.RECEIVING &&
            after.holder != null &&
            ProtocolHelpers.bytesEqual(after.holder.shortId, packet.header.senderShortId)
          ) {
            voiceRxAccounting.recordForwarded()
            voiceRxStats.recordFrame(
              roomId = roomId,
              senderShortIdHex = senderShortHex,
              sessionId = packet.header.sessionId,
              seq = packet.seq,
              nowMs = nowMs
            )
            emitSinkSafe(
              EngineSinkEvent.VoicePayload(
                roomId = roomId,
                holderShortId = packet.header.senderShortId.copyOf(),
                seq = packet.seq,
                timestamp = packet.timestamp,
                bytes = packet.payload.copyOf()
              )
            )
          } else {
            incrementDropped(DROP_VOICE_NOT_HOLDER)
            val localId = localShortId
            val reason = when {
              localId != null && ProtocolHelpers.bytesEqual(localId, packet.header.senderShortId) ->
                VOICE_DROP_SELF_ECHO
              after.status == FloorStatus.IDLE &&
                after.peerLastFloorSeq[senderShortHex]?.ended == true ->
                VOICE_DROP_AFTER_STOP
              after.status == FloorStatus.TALKING ||
                (after.status == FloorStatus.RECEIVING &&
                  (after.holder == null ||
                    !ProtocolHelpers.bytesEqual(after.holder.shortId, packet.header.senderShortId))) ->
                VOICE_DROP_NOT_HOLDER_YET
              else -> VOICE_DROP_OTHER_NOT_HOLDER
            }
            voiceRxAccounting.recordDrop(reason)
          }
        }
      }
    } catch (_: Throwable) {
      incrementDropped(DROP_INTERNAL_ERROR)
    }
  }

  /** True if a current room key is installed for [roomId] (the key copy is wiped at once). */
  fun hasRoomKey(roomId: Long): Boolean {
    val current = keyring.getCurrent(roomId) ?: return false
    current.key.fill(0)
    return true
  }

  fun pttDown(roomId: Long, priority: Int? = null, nowMs: Long = clock.nowMs()) {
    if (localShortId == null) {
      return
    }
    val roomState = getOrCreateRoomState(roomId)
    val transition = FloorReducer.reduce(roomState, FloorEvent.PttDown(priority), nowMs)
    floorStates[roomId] = transition.state
    dispatchFloorEffects(roomId, transition.effects, nowMs)
  }

  fun pttUp(roomId: Long, nowMs: Long = clock.nowMs()) {
    val roomState = floorStates[roomId] ?: return
    val transition = FloorReducer.reduce(roomState, FloorEvent.PttUp, nowMs)
    floorStates[roomId] = transition.state
    dispatchFloorEffects(roomId, transition.effects, nowMs)
  }

  /**
   * Seals and fans out one Opus voice frame while local device is TALKING in `roomId`.
   * Returns true if sealed and sent to fan-out, false if not talking, no key, or payload too large.
   */
  fun sendVoiceFrame(
    roomId: Long,
    opusBytes: ByteArray,
    nowMs: Long = clock.nowMs()
  ): Boolean {
    val shortId = localShortId ?: return false
    val state = floorStates[roomId] ?: return false
    if (state.status != FloorStatus.TALKING) {
      return false
    }
    if (opusBytes.size > ProtocolConstants.MAX_SECURE_VOICE_PAYLOAD_BYTES) {
      return false
    }

    val currentKey = keyring.getCurrent(roomId)
    if (currentKey == null) {
      txNoKeyDrops += 1L
      return false
    }

    return try {
      val seq = allocateNextTxSeq(roomId, PacketType.VOICE)
      val timestamp = voiceTimestampByRoom[roomId] ?: 0L
      voiceTimestampByRoom[roomId] = (timestamp + ProtocolConstants.VOICE_SAMPLES_PER_FRAME.toLong()) and 0xFFFFFFFFL

      val packet = VoicePacket(
        header = CommonHeader(
          flags = PacketFlags.SECURE,
          senderShortId = shortId.copyOf(),
          roomId = roomId,
          keyEpoch = currentKey.keyEpoch,
          sessionId = sessionId
        ),
        seq = seq,
        timestamp = timestamp,
        codec = AudioCodec.OPUS_16KHZ_MONO_20MS,
        payload = opusBytes.copyOf()
      )
      val wire = sealer.seal(packet, currentKey.key, subkeyCache)
      txVoicePackets += 1L
      emitTap(wire, PacketType.VOICE, null)
      fanOut(wire, repeat = 1, nowMs = nowMs)
      true
    } finally {
      currentKey.key.fill(0)
    }
  }

  /**
   * Drives floor timeouts/heartbeats and peer expiry. Never throws.
   */
  fun onTick(nowMs: Long = clock.nowMs()) {
    try {
      peerTable?.let { table ->
        val expired = table.pruneExpired(nowMs)
        if (expired.isNotEmpty()) {
          emitSinkSafe(EngineSinkEvent.PeerChanged(table.snapshot()))
        }
      }

      for ((roomId, state) in floorStates.entries.toList()) {
        if (state.status == FloorStatus.IDLE) {
          continue
        }
        val transition = FloorReducer.reduce(state, FloorEvent.Tick, nowMs)
        floorStates[roomId] = transition.state
        dispatchFloorEffects(roomId, transition.effects, nowMs)
      }
    } catch (_: Throwable) {
      incrementDropped(DROP_INTERNAL_ERROR)
    }
  }

  /**
   * Returns null when every room is IDLE (no timer wake-ups needed), otherwise at most 50 ms.
   */
  fun nextTickDelayMs(nowMs: Long = clock.nowMs()): Long? {
    var minDelay: Long? = null
    for (state in floorStates.values) {
      val holder = state.holder ?: continue
      val roomDelay: Long? = when (state.status) {
        FloorStatus.IDLE -> null
        FloorStatus.TALKING -> {
          val lastHb = state.lastHeartbeatSentMs ?: holder.startedMs
          val hbRemaining = (lastHb + state.config.heartbeatIntervalMs) - nowMs
          val maxTalkRemaining = (holder.startedMs + state.config.maxTalkMs) - nowMs
          minOf(hbRemaining, maxTalkRemaining)
        }
        FloorStatus.RECEIVING -> {
          (holder.lastHeardMs + state.config.watchdogMs) - nowMs
        }
      }
      if (roomDelay != null) {
        val clamped = roomDelay.coerceIn(0L, MAX_ACTIVE_TICK_DELAY_MS)
        minDelay = if (minDelay == null) clamped else minOf(minDelay, clamped)
      }
    }
    return minDelay
  }

  fun getStatsSnapshot(): EngineStatsSnapshot = EngineStatsSnapshot(
    rxOk = rxOk,
    rxDropped = LinkedHashMap(rxDropped),
    txVoicePackets = txVoicePackets,
    txFloorPackets = txFloorPackets,
    txDatagramsSent = txDatagramsSent,
    txSendErrors = txSendErrors,
    txNoKeyDrops = txNoKeyDrops,
    addressMismatches = (peerTable?.addressMismatches ?: 0L) + fallbackAddressMismatches,
    sessionRotations = sessionRotations,
    peerCount = peerTable?.size() ?: 0,
    replayTableSize = replayTable.size(),
    subkeyCacheSize = subkeyCache.size()
  )

  fun emitStatsSnapshot() {
    emitSinkSafe(EngineSinkEvent.Stat(getStatsSnapshot()))
  }

  fun getRoomFloorState(roomId: Long): FloorState? = floorStates[roomId]

  fun listRoomFloorStates(): List<FloorState> = floorStates.values.sortedBy { it.config.roomId }

  fun getVoiceRxStatsSnapshot(): List<VoiceRxSenderStatsSnapshot> = voiceRxStats.snapshot()

  fun getVoiceRxAccountingSnapshot(): VoiceRxAccountingSnapshot = voiceRxAccounting.snapshot()

  fun clearVoiceRxStats() {
    voiceRxStats.clear()
    voiceRxAccounting.clear()
  }

  fun clearKeys() {
    keyring.clear()
    subkeyCache.clear()
    replayTable.clear()
    voiceRxStats.clear()
    voiceRxAccounting.clear()
  }

  fun getPeersSnapshot(): List<PeerEntry> = peerTable?.snapshot() ?: emptyList()

  fun currentSessionId(): Long = sessionId

  fun replayTableSize(): Int = replayTable.size()

  fun subkeyCacheSize(): Int = subkeyCache.size()

  fun peerCount(): Int = peerTable?.size() ?: 0

  internal fun setNextTxSeqForTest(roomId: Long, packetType: Int, nextSeq: Long) {
    txSeqByStream[roomId to packetType] = nextSeq and 0xFFFFFFFFL
  }

  private fun getOrCreateRoomState(roomId: Long): FloorState {
    floorStates[roomId]?.let { return it }
    val shortId = requireNotNull(localShortId) { "Local identity must be set first" }
    val saved = try {
      floorSeqStore?.load(ProtocolHelpers.bytesToHex(shortId), roomId)
    } catch (_: Throwable) {
      null
    }
    val created = FloorReducer.createInitialState(
      FloorConfig(
        roomId = roomId,
        localShortId = shortId.copyOf(),
        localPriority = defaultPriority,
        heartbeatIntervalMs = FloorTimingDefaults.HEARTBEAT_INTERVAL_MS,
        watchdogMs = FloorTimingDefaults.WATCHDOG_MS,
        contentionWindowMs = FloorTimingDefaults.CONTENTION_WINDOW_MS,
        maxTalkMs = FloorTimingDefaults.MAX_TALK_MS
      ),
      initialLocalFloorSeq = FloorSeqStore.seedFor(saved)
    )
    floorStates[roomId] = created
    return created
  }

  private fun dispatchFloorEffects(roomId: Long, effects: List<FloorEffect>, nowMs: Long) {
    for (effect in effects) {
      when (effect) {
        is FloorEffect.SendFloor -> sendFloorEffect(roomId, effect, nowMs)
        FloorEffect.StartCapture -> emitSinkSafe(EngineSinkEvent.StartCapture(roomId))
        FloorEffect.StopCapture -> emitSinkSafe(EngineSinkEvent.StopCapture(roomId))
        is FloorEffect.StartPlayback ->
          emitSinkSafe(EngineSinkEvent.StartPlayback(roomId, effect.holder.copyOf()))
        FloorEffect.StopPlayback -> emitSinkSafe(EngineSinkEvent.StopPlayback(roomId))
        is FloorEffect.EmitBusy ->
          emitSinkSafe(EngineSinkEvent.Busy(roomId, effect.holder.copyOf()))
        is FloorEffect.EmitFloorLost ->
          emitSinkSafe(EngineSinkEvent.FloorLost(roomId, effect.winner.copyOf()))
        FloorEffect.EmitIdle -> emitSinkSafe(EngineSinkEvent.Idle(roomId))
      }
    }
  }

  private fun sendFloorEffect(roomId: Long, effect: FloorEffect.SendFloor, nowMs: Long) {
    val shortId = localShortId ?: return
    if (effect.action == FloorAction.START) {
      try {
        floorSeqStore?.save(ProtocolHelpers.bytesToHex(shortId), roomId, effect.floorSeq)
      } catch (_: Throwable) {
        // A lost save only costs the restart gap; never block the floor.
      }
    }
    val currentKey = keyring.getCurrent(roomId)
    if (currentKey == null) {
      txNoKeyDrops += 1L
      return
    }
    try {
      // Seal ONCE and send the exact same wire bytes `repeat` times (never reuse (subkey, nonce)).
      val seq = allocateNextTxSeq(roomId, PacketType.FLOOR)
      val packet = FloorPacket(
        header = CommonHeader(
          flags = PacketFlags.SECURE,
          senderShortId = shortId.copyOf(),
          roomId = roomId,
          keyEpoch = currentKey.keyEpoch,
          sessionId = sessionId
        ),
        action = effect.action,
        priority = effect.priority,
        floorSeq = effect.floorSeq,
        seq = seq
      )
      val wire = sealer.seal(packet, currentKey.key, subkeyCache)
      txFloorPackets += 1L
      emitTap(wire, PacketType.FLOOR, null)
      fanOut(wire, repeat = effect.repeat.coerceAtLeast(1), nowMs = nowMs)
    } finally {
      currentKey.key.fill(0)
    }
  }

  /**
   * Sends an already-sealed packet (tunnelled from another site) to the LAN peers, unchanged,
   * `repeat` times. Not tapped again. Never throws.
   */
  fun relayToLan(wire: ByteArray, repeat: Int, nowMs: Long = clock.nowMs()) {
    try {
      fanOut(wire, repeat.coerceIn(1, 3), nowMs)
    } catch (_: Throwable) {
      incrementDropped(DROP_INTERNAL_ERROR)
    }
  }

  private fun emitTap(bytes: ByteArray, type: Int, source: String?) {
    val tap = packetTap ?: return
    try {
      tap(bytes, type, source)
    } catch (_: Throwable) {
      // a bridge problem must never break the floor
    }
  }

  /** Sender short id sits at header bytes 4..11 (see ProtocolCodec). */
  private fun isOwnPacket(bytes: ByteArray, localId: ByteArray): Boolean {
    val start = 4
    if (bytes.size < start + localId.size) return false
    for (i in localId.indices) {
      if (bytes[start + i] != localId[i]) return false
    }
    return true
  }

  private fun fanOut(wire: ByteArray, repeat: Int, nowMs: Long) {
    val peers = peerTable?.livePeers(nowMs) ?: return
    if (peers.isEmpty()) {
      return
    }
    for (r in 0 until repeat) {
      for (peer in peers) {
        val result = try {
          udpOut.send(peer.ip, peer.udpPort, wire)
        } catch (_: Throwable) {
          UdpSendResult.Err("EXCEPTION")
        }
        when (result) {
          UdpSendResult.Ok -> txDatagramsSent += 1L
          is UdpSendResult.Err -> txSendErrors += 1L
        }
      }
    }
  }

  private fun allocateNextTxSeq(roomId: Long, packetType: Int): Long {
    val key = roomId to packetType
    var seq = txSeqByStream[key] ?: 0L
    if (PacketCrypto.needsSessionRotation(seq)) {
      rotateSession()
      seq = 0L
    }
    txSeqByStream[key] = (seq + 1L) and 0xFFFFFFFFL
    return seq
  }

  private fun rotateSession() {
    val previous = sessionId
    var next = drawRandomU32()
    var attempts = 0
    while (next == previous && attempts < 16) {
      next = drawRandomU32()
      attempts += 1
    }
    if (next == previous) {
      next = (previous + 1L) and 0xFFFFFFFFL
    }
    sessionId = next
    txSeqByStream.clear()
    sessionRotations += 1L
  }

  private fun drawRandomU32(): Long {
    val b = random.bytes(4)
    require(b.size == 4) { "EngineRandom.bytes(4) returned ${b.size} bytes" }
    val b0 = (b[0].toInt() and 0xFF).toLong()
    val b1 = (b[1].toInt() and 0xFF).toLong()
    val b2 = (b[2].toInt() and 0xFF).toLong()
    val b3 = (b[3].toInt() and 0xFF).toLong()
    return (b0 shl 24) or (b1 shl 16) or (b2 shl 8) or b3
  }

  private fun isVoiceHeaderPacket(bytes: ByteArray): Boolean {
    if (bytes.size < 3) return false
    return (bytes[0].toInt() and 0xFF) == ProtocolConstants.PROTOCOL_MAGIC &&
      (bytes[1].toInt() and 0xFF) == ProtocolConstants.PROTOCOL_VERSION &&
      (bytes[2].toInt() and 0xFF) == PacketType.VOICE
  }

  private fun incrementDropped(reason: String) {
    rxDropped[reason] = (rxDropped[reason] ?: 0L) + 1L
  }

  private fun emitSinkSafe(event: EngineSinkEvent) {
    try {
      sink.onEvent(event)
    } catch (_: Throwable) {
      // Sink errors never escape core callbacks
    }
  }
}
