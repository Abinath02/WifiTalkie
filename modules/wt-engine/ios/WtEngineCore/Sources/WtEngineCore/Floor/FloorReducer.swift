// Swift twin of engine/core/floor/FloorReducer.kt: the pure per-room floor-control reducer.
// No clocks or I/O; time comes in as `nowMs` and Tick drives the timers.

public enum FloorReducer {
  /// `initialLocalFloorSeq`: the last floorSeq this device may have used (ADR-037), 0 when unknown.
  public static func createInitialState(config: FloorConfig, initialLocalFloorSeq: UInt16 = 0) -> FloorState {
    precondition(config.localShortId.count == ProtocolConstants.senderShortIdBytes, "localShortId must be 8 bytes")
    return FloorState(
      status: .IDLE, holder: nil, localFloorSeq: initialLocalFloorSeq, lastHeartbeatSentMs: nil,
      peerLastFloorSeq: [:], config: config)
  }

  public static func reduce(_ state: FloorState, _ event: FloorEvent, nowMs: Int64) -> FloorTransition {
    switch event {
    case .pttDown(let p): return pttDown(state, p, nowMs)
    case .pttUp: return pttUp(state)
    case .tick: return tick(state, nowMs)
    case .rxFloor(let packet): return rxFloor(state, packet, nowMs)
    case .rxVoice(let sender, let seq): return rxVoice(state, sender, seq, nowMs)
    }
  }

  private static func same(_ s: FloorState) -> FloorTransition { FloorTransition(state: s, effects: []) }

  private static func isStale(_ record: PeerFloorSeqRecord?, _ incoming: UInt16) -> Bool {
    guard let record else { return false }
    if ProtocolHelpers.isNewerU16(incoming, record.floorSeq) { return false }
    if incoming == record.floorSeq { return record.ended }
    return true
  }

  private static func withPeer(
    _ map: [String: PeerFloorSeqRecord], _ hex: String, _ seq: UInt16, ended: Bool
  ) -> [String: PeerFloorSeqRecord] {
    var next = map
    next[hex] = PeerFloorSeqRecord(floorSeq: seq, ended: ended)
    return next
  }

  private static func challengerWins(
    _ holder: FloorHolder, _ challenger: [UInt8], _ priority: UInt8, _ nowMs: Int64, _ window: Int64
  ) -> Bool {
    // (d) strictly higher priority always preempts.
    if priority > holder.priority { return true }
    if priority < holder.priority { return false }
    // (c)(e) equal priority resolves only inside the contention window: lower unsigned shortId wins.
    if nowMs - holder.startedMs > window { return false }
    return ProtocolHelpers.compareBytes(challenger, holder.shortId) < 0
  }

  private static func startTalking(_ state: FloorState, _ priority: UInt8, _ nowMs: Int64) -> FloorState {
    var s = state
    let seq = state.localFloorSeq &+ 1
    s.status = .TALKING
    s.localFloorSeq = seq
    s.lastHeartbeatSentMs = nowMs
    s.holder = FloorHolder(
      shortId: state.config.localShortId, priority: priority, floorSeq: seq, lastHeardMs: nowMs, startedMs: nowMs)
    return s
  }

  private static func pttDown(_ state: FloorState, _ override: UInt8?, _ nowMs: Int64) -> FloorTransition {
    let priority = override ?? state.config.localPriority
    if state.status == .TALKING { return same(state) }

    if state.status == .RECEIVING, let holder = state.holder {
      // (b) busy unless strictly higher priority preempts.
      if priority <= holder.priority {
        return FloorTransition(state: state, effects: [.emitBusy(holder: holder.shortId)])
      }
      let next = startTalking(state, priority, nowMs)
      return FloorTransition(
        state: next,
        effects: [
          .stopPlayback,
          .sendFloor(
            action: FloorAction.start, priority: priority, floorSeq: next.localFloorSeq,
            repeat: FloorTimingDefaults.startStopRepeat),
          .startCapture,
        ])
    }

    // (a) IDLE -> TALKING at once.
    let next = startTalking(state, priority, nowMs)
    return FloorTransition(
      state: next,
      effects: [
        .sendFloor(
          action: FloorAction.start, priority: priority, floorSeq: next.localFloorSeq,
          repeat: FloorTimingDefaults.startStopRepeat),
        .startCapture,
      ])
  }

  private static func stopTalking(_ state: FloorState, _ holder: FloorHolder) -> FloorTransition {
    var s = state
    s.status = .IDLE
    s.holder = nil
    s.lastHeartbeatSentMs = nil
    return FloorTransition(
      state: s,
      effects: [
        .stopCapture,
        .sendFloor(
          action: FloorAction.stop, priority: holder.priority, floorSeq: holder.floorSeq ?? state.localFloorSeq,
          repeat: FloorTimingDefaults.startStopRepeat),
        .emitIdle,
      ])
  }

  private static func pttUp(_ state: FloorState) -> FloorTransition {
    guard state.status == .TALKING, let holder = state.holder else { return same(state) }
    return stopTalking(state, holder)
  }

  private static func tick(_ state: FloorState, _ nowMs: Int64) -> FloorTransition {
    guard state.status != .IDLE, let holder = state.holder else { return same(state) }

    if state.status == .TALKING {
      // (g) forced stop after maxTalkMs.
      if nowMs - holder.startedMs >= state.config.maxTalkMs { return stopTalking(state, holder) }
      // (a) heartbeat every heartbeatIntervalMs.
      let last = state.lastHeartbeatSentMs ?? holder.startedMs
      if nowMs - last >= state.config.heartbeatIntervalMs {
        var s = state
        s.lastHeartbeatSentMs = nowMs
        s.holder?.lastHeardMs = nowMs
        return FloorTransition(
          state: s,
          effects: [
            .sendFloor(
              action: FloorAction.heartbeat, priority: holder.priority,
              floorSeq: holder.floorSeq ?? state.localFloorSeq, repeat: FloorTimingDefaults.heartbeatRepeat)
          ])
      }
      return same(state)
    }

    // RECEIVING: (g) watchdog releases to IDLE.
    if nowMs - holder.lastHeardMs >= state.config.watchdogMs {
      var s = state
      s.status = .IDLE
      s.holder = nil
      return FloorTransition(state: s, effects: [.stopPlayback, .emitIdle])
    }
    return same(state)
  }

  private static func receiving(
    _ state: FloorState, _ sender: [UInt8], _ priority: UInt8, _ floorSeq: UInt16, _ hex: String, _ nowMs: Int64
  ) -> FloorState {
    var s = state
    s.status = .RECEIVING
    s.lastHeartbeatSentMs = nil
    s.holder = FloorHolder(shortId: sender, priority: priority, floorSeq: floorSeq, lastHeardMs: nowMs, startedMs: nowMs)
    s.peerLastFloorSeq = withPeer(state.peerLastFloorSeq, hex, floorSeq, ended: false)
    return s
  }

  private static func rxStart(_ state: FloorState, _ p: FloorPacket, _ hex: String, _ nowMs: Int64) -> FloorTransition {
    let sender = p.header.senderShortId
    guard state.status != .IDLE, let holder = state.holder else {
      return FloorTransition(
        state: receiving(state, sender, p.priority, p.floorSeq, hex, nowMs), effects: [.startPlayback(holder: sender)])
    }

    // Same remote holder re-sending START (repeat copy, or a newer burst after a lost STOP).
    if state.status == .RECEIVING && holder.shortId == sender {
      let newBurst = holder.floorSeq.map { ProtocolHelpers.isNewerU16(p.floorSeq, $0) } ?? false
      var s = state
      s.holder = FloorHolder(
        shortId: holder.shortId, priority: p.priority, floorSeq: p.floorSeq, lastHeardMs: nowMs,
        startedMs: newBurst ? nowMs : holder.startedMs)
      s.peerLastFloorSeq = withPeer(state.peerLastFloorSeq, hex, p.floorSeq, ended: false)
      return same(s)
    }

    if !challengerWins(holder, sender, p.priority, nowMs, state.config.contentionWindowMs) { return same(state) }

    let next = receiving(state, sender, p.priority, p.floorSeq, hex, nowMs)
    if state.status == .TALKING {
      return FloorTransition(
        state: next, effects: [.stopCapture, .emitFloorLost(winner: sender), .startPlayback(holder: sender)])
    }
    return FloorTransition(state: next, effects: [.stopPlayback, .startPlayback(holder: sender)])
  }

  private static func rxHeartbeat(_ state: FloorState, _ p: FloorPacket, _ hex: String, _ nowMs: Int64) -> FloorTransition {
    let sender = p.header.senderShortId
    // (f) late joiner adopts an unknown holder.
    guard state.status != .IDLE, let holder = state.holder else {
      return FloorTransition(
        state: receiving(state, sender, p.priority, p.floorSeq, hex, nowMs), effects: [.startPlayback(holder: sender)])
    }
    if state.status == .RECEIVING && holder.shortId == sender {
      var s = state
      s.holder?.priority = p.priority
      s.holder?.floorSeq = p.floorSeq
      s.holder?.lastHeardMs = nowMs
      s.peerLastFloorSeq = withPeer(state.peerLastFloorSeq, hex, p.floorSeq, ended: false)
      return same(s)
    }
    return same(state)
  }

  private static func rxStop(_ state: FloorState, _ p: FloorPacket, _ hex: String) -> FloorTransition {
    // (h) STOP from anyone but the current remote holder is ignored.
    guard state.status == .RECEIVING, let holder = state.holder, holder.shortId == p.header.senderShortId else {
      return same(state)
    }
    var s = state
    s.status = .IDLE
    s.holder = nil
    s.peerLastFloorSeq = withPeer(state.peerLastFloorSeq, hex, p.floorSeq, ended: true)
    return FloorTransition(state: s, effects: [.stopPlayback, .emitIdle])
  }

  private static func rxFloor(_ state: FloorState, _ p: FloorPacket, _ nowMs: Int64) -> FloorTransition {
    if p.header.roomId != state.config.roomId { return same(state) }
    if p.header.senderShortId == state.config.localShortId { return same(state) }
    let hex = ProtocolHelpers.bytesToHex(p.header.senderShortId)
    if isStale(state.peerLastFloorSeq[hex], p.floorSeq) { return same(state) }
    switch p.action {
    case FloorAction.start: return rxStart(state, p, hex, nowMs)
    case FloorAction.heartbeat: return rxHeartbeat(state, p, hex, nowMs)
    case FloorAction.stop: return rxStop(state, p, hex)
    default: return same(state)
    }
  }

  private static func rxVoice(_ state: FloorState, _ sender: [UInt8], _ floorSeq: UInt16?, _ nowMs: Int64) -> FloorTransition {
    if sender == state.config.localShortId { return same(state) }
    let hex = ProtocolHelpers.bytesToHex(sender)
    if let fs = floorSeq, isStale(state.peerLastFloorSeq[hex], fs) { return same(state) }

    guard state.status != .IDLE, let holder = state.holder else {
      // No ghost re-adoption after an explicit STOP when the voice carries no floorSeq.
      if floorSeq == nil && state.peerLastFloorSeq[hex]?.ended == true { return same(state) }
      var s = state
      s.status = .RECEIVING
      s.lastHeartbeatSentMs = nil
      s.holder = FloorHolder(
        shortId: sender, priority: FloorPriority.normal, floorSeq: floorSeq, lastHeardMs: nowMs, startedMs: nowMs)
      if let fs = floorSeq { s.peerLastFloorSeq = withPeer(state.peerLastFloorSeq, hex, fs, ended: false) }
      return FloorTransition(state: s, effects: [.startPlayback(holder: sender)])
    }

    if state.status == .RECEIVING && holder.shortId == sender {
      var s = state
      s.holder?.floorSeq = floorSeq ?? holder.floorSeq
      s.holder?.lastHeardMs = nowMs
      if let fs = floorSeq { s.peerLastFloorSeq = withPeer(state.peerLastFloorSeq, hex, fs, ended: false) }
      return same(s)
    }
    return same(state)
  }
}
