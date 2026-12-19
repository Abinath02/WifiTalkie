// Swift twin of engine/core/net/NetInterfaces.kt and EngineCore.kt: the pure, single-threaded
// network core (keyring + SECURE envelope, per-room floor reducers, peer fan-out, session
// rotation). No sockets, threads, timers or clock: everything is injected.

public protocol EngineClock: AnyObject { func nowMs() -> Int64 }
public protocol EngineRandom: AnyObject { func bytes(_ n: Int) -> [UInt8] }

public enum UdpSendResult: Equatable, Sendable {
  case ok
  case err(String)
}

public protocol UdpOut: AnyObject {
  func send(ip: String, port: Int, bytes: [UInt8]) -> UdpSendResult
}

public typealias PacketSealer = (ProtocolPacket, [UInt8], SubkeyCache) throws -> [UInt8]

public struct EngineStatsSnapshot: Equatable, Sendable {
  public var rxOk: Int64
  public var rxDropped: [String: Int64]
  public var txVoicePackets: Int64
  public var txFloorPackets: Int64
  public var txDatagramsSent: Int64
  public var txSendErrors: Int64
  public var txNoKeyDrops: Int64
  public var addressMismatches: Int64
  public var sessionRotations: Int64
  public var peerCount: Int
  public var replayTableSize: Int
  public var subkeyCacheSize: Int
}

public enum EngineSinkEvent: Equatable, Sendable {
  case startCapture(roomId: UInt32)
  case stopCapture(roomId: UInt32)
  case startPlayback(roomId: UInt32, holderShortId: [UInt8])
  case stopPlayback(roomId: UInt32)
  case busy(roomId: UInt32, holderShortId: [UInt8])
  case floorLost(roomId: UInt32, winnerShortId: [UInt8])
  case idle(roomId: UInt32)
  case voicePayload(roomId: UInt32, holderShortId: [UInt8], seq: UInt32, timestamp: UInt32, bytes: [UInt8])
  case peerChanged([PeerEntry])
  case stat(EngineStatsSnapshot)
}

public protocol EngineSink: AnyObject { func onEvent(_ event: EngineSinkEvent) }

public final class EngineCore {
  public static let maxActiveTickDelayMs: Int64 = 50
  public static let dropNoLocalIdentity = "NO_LOCAL_IDENTITY"
  public static let dropVoiceNotHolder = "VOICE_NOT_HOLDER"
  public static let dropInternalError = "INTERNAL_ERROR"
  /// A tunnelled copy of this device's own packet came back (ADR-052).
  public static let dropOwnPacket = "OWN_PACKET"
  /// Source of datagrams from the LAN socket (anything else is a hub link id).
  public static let sourceLan = "lan"
  public static let voiceDropAfterStop = "after_stop"
  public static let voiceDropNotHolderYet = "not_holder_yet"
  public static let voiceDropSelfEcho = "self_echo"
  public static let voiceDropOtherNotHolder = "other_not_holder"

  private let udpOut: UdpOut
  private let clock: EngineClock
  private let random: EngineRandom
  private let sink: EngineSink
  private let sealer: PacketSealer
  private let peerTtlMs: Int64
  private let maxPeers: Int
  private let floorSeqStore: FloorSeqStore?

  private let keyring = RoomKeyring()
  private let subkeyCache: SubkeyCache
  private let replayTable: ReplayWindowTable
  private let openOptions: OpenPacketOptions

  private var localPeerId: [UInt8]?
  private var localShortId: [UInt8]?
  private var defaultPriority = FloorPriority.normal
  private var peerTable: PeerTable?

  private var sessionId: UInt32 = 0
  private struct Stream: Hashable { let room: UInt32; let type: UInt8 }
  private var txSeq: [Stream: UInt32] = [:]
  private var voiceTimestamp: [UInt32: UInt32] = [:]
  private var floorStates: [UInt32: FloorState] = [:]
  private let voiceRxStats = VoiceRxStatsTracker()
  private let voiceRxAccounting = VoiceRxAccountingTracker()

  private var rxOk: Int64 = 0
  private var rxDropped: [String: Int64] = [:]
  private var txVoicePackets: Int64 = 0
  private var txFloorPackets: Int64 = 0
  private var txDatagramsSent: Int64 = 0
  private var txSendErrors: Int64 = 0
  private var txNoKeyDrops: Int64 = 0
  private var fallbackAddressMismatches: Int64 = 0
  private var sessionRotations: Int64 = 0

  /// Phone hub bridge (ADR-052): every packet accepted as fresh and authentic (source = "lan"
  /// or the hub link id) and every packet sealed here (source = nil, once per packet).
  public var packetTap: (([UInt8], UInt8, String?) -> Void)?

  public init(
    udpOut: UdpOut, clock: EngineClock, random: EngineRandom, sink: EngineSink,
    sealer: @escaping PacketSealer = { try PacketCrypto.sealPacket($0, roomKey: $1, subkeyCache: $2) },
    peerTtlMs: Int64 = PeerTable.defaultPeerTtlMs, maxPeers: Int = PeerTable.maxPeers,
    subkeyCacheMaxEntries: Int = 512, replayTableMaxEntries: Int = 1024, floorSeqStore: FloorSeqStore? = nil
  ) {
    self.udpOut = udpOut
    self.clock = clock
    self.random = random
    self.sink = sink
    self.sealer = sealer
    self.peerTtlMs = peerTtlMs
    self.maxPeers = maxPeers
    self.floorSeqStore = floorSeqStore
    subkeyCache = SubkeyCache(maxEntries: subkeyCacheMaxEntries)
    replayTable = ReplayWindowTable(maxEntries: replayTableMaxEntries)
    openOptions = OpenPacketOptions(allowPlaintext: false, replayTable: replayTable, subkeyCache: subkeyCache)
    sessionId = drawRandomU32()
    let cache = subkeyCache
    keyring.onEvict { room, epoch in cache.evictRoomEpoch(roomId: room, keyEpoch: epoch) }
  }

  public func setLocalIdentity(peerId: [UInt8], shortId: [UInt8], defaultPriority: UInt8 = FloorPriority.normal, teamId: [UInt8]? = nil) {
    precondition(peerId.count == DiscoveryCodec.peerIdBytes, "peerId must be 32 bytes")
    precondition(shortId.count == ProtocolConstants.senderShortIdBytes, "shortId must be 8 bytes")
    precondition(defaultPriority <= FloorPriority.emergency, "Invalid defaultPriority")
    let prevPeerHex = localPeerId.map(ProtocolHelpers.bytesToHex)
    let prevShort = localShortId
    localPeerId = peerId
    localShortId = shortId
    self.defaultPriority = defaultPriority

    let peerHex = ProtocolHelpers.bytesToHex(peerId)
    let tag = teamId.map(DiscoveryCodec.computeTeamTagHex) ?? "0000000000000000"
    if peerTable == nil || prevPeerHex != peerHex || peerTable!.localTeamTagHex != tag {
      peerTable = PeerTable(localTeamTagHex: tag, localPeerIdHex: peerHex, peerTtlMs: peerTtlMs, maxPeers: maxPeers)
    }
    if let prev = prevShort, prev != shortId {
      floorStates.removeAll()
    } else {
      for (room, var st) in floorStates {
        st.config.localShortId = shortId
        st.config.localPriority = defaultPriority
        floorStates[room] = st
      }
    }
  }

  public func setRoomKey(roomId: UInt32, keyEpoch: UInt8, key: [UInt8]) {
    keyring.setKey(roomId: roomId, keyEpoch: keyEpoch, key: key)
    if localShortId != nil { _ = getOrCreateRoomState(roomId) }
  }

  @discardableResult
  public func removeRoomKey(roomId: UInt32, keyEpoch: UInt8? = nil) -> Bool {
    if let e = keyEpoch { return keyring.removeKey(roomId: roomId, keyEpoch: e) }
    return keyring.removeRoom(roomId: roomId)
  }

  @discardableResult
  public func onPeerDiscovered(_ record: DiscoveryRecord, ip: String, nowMs: Int64? = nil, nsdPresent: Bool = false) -> PeerUpsertResult {
    guard let table = peerTable else { return .ignoredForeignTeam }
    let res = table.upsertDiscovered(record, ip: ip, nowMs: nowMs ?? clock.nowMs(), nsdPresent: nsdPresent)
    switch res {
    case .added, .updated(_, addressChanged: true): emit(.peerChanged(table.snapshot()))
    default: break
    }
    return res
  }

  @discardableResult
  public func onPeerNsdLost(_ peerIdHex: String, nowMs: Int64? = nil) -> Bool {
    guard let table = peerTable else { return false }
    let updated = table.markNsdLost(peerIdHex, nowMs: nowMs ?? clock.nowMs())
    if updated { emit(.peerChanged(table.snapshot())) }
    return updated
  }

  @discardableResult
  public func setPeerLinkOpen(_ peerIdHex: String, open: Bool, nowMs: Int64? = nil, clearNsdOnClose: Bool = false) -> Bool {
    guard let table = peerTable else { return false }
    let updated = table.markLinkOpen(peerIdHex, open: open, nowMs: nowMs ?? clock.nowMs(), clearNsdOnClose: clearNsdOnClose)
    if updated { emit(.peerChanged(table.snapshot())) }
    return updated
  }

  @discardableResult
  public func onNetworkChanged() -> [PeerEntry] {
    guard let table = peerTable else { return [] }
    let dropped = table.onNetworkChanged()
    if !dropped.isEmpty { emit(.peerChanged([])) }
    return dropped
  }

  public func getPeer(_ peerIdHex: String) -> PeerEntry? { peerTable?.get(peerIdHex) }

  @discardableResult
  public func markPeerAuthenticated(_ peerIdHex: String, _ authenticated: Bool = true) -> Bool {
    guard let table = peerTable else { return false }
    let updated = table.markAuthenticated(peerIdHex, authenticated)
    if updated { emit(.peerChanged(table.snapshot())) }
    return updated
  }

  /// Processes one incoming datagram. Never traps on untrusted input.
  public func onDatagram(srcIp: String, srcPort: Int, bytes: [UInt8], nowMs: Int64? = nil, source: String = EngineCore.sourceLan) {
    let now = nowMs ?? clock.nowMs()
    guard let localId = localShortId else { return dropped(Self.dropNoLocalIdentity) }
    let tunnelled = source != Self.sourceLan
    if tunnelled && bytes.count >= 12 && Array(bytes[4..<12]) == localId { return dropped(Self.dropOwnPacket) }

    let packet: ProtocolPacket
    switch PacketCrypto.openPacket(bytes, keyring: keyring, options: openOptions) {
    case .failure(let r):
      dropped(r.rawValue)
      if bytes.count >= 3 && bytes[0] == ProtocolConstants.protocolMagic && bytes[1] == ProtocolConstants.protocolVersion
        && bytes[2] == PacketType.voice
      {
        voiceRxAccounting.recordDrop(r.rawValue)
      }
      return
    case .success(let o):
      packet = o.packet
    }
    rxOk += 1
    let h = packet.header
    let senderHex = ProtocolHelpers.bytesToHex(h.senderShortId)
    if !tunnelled {
      if let table = peerTable {
        table.verifySourceAddress(shortIdHex: senderHex, srcIp: srcIp, srcPort: srcPort, nowMs: now)
      } else {
        fallbackAddressMismatches += 1
      }
    }
    tap(bytes, packet.type, source)

    let room = h.roomId
    let state = getOrCreateRoomState(room)
    switch packet {
    case .floor(let p):
      let t = FloorReducer.reduce(state, .rxFloor(p), nowMs: now)
      floorStates[room] = t.state
      dispatch(room, t.effects, now)
    case .voice(let p):
      voiceRxAccounting.recordAuthenticatedReceived()
      let t = FloorReducer.reduce(state, .rxVoice(senderShortId: h.senderShortId, floorSeq: nil), nowMs: now)
      floorStates[room] = t.state
      dispatch(room, t.effects, now)
      let after = t.state
      if after.status == .RECEIVING, let holder = after.holder, holder.shortId == h.senderShortId {
        voiceRxAccounting.recordForwarded()
        voiceRxStats.recordFrame(roomId: room, senderShortIdHex: senderHex, sessionId: h.sessionId, seq: p.seq, nowMs: now)
        emit(.voicePayload(roomId: room, holderShortId: h.senderShortId, seq: p.seq, timestamp: p.timestamp, bytes: p.payload))
      } else {
        dropped(Self.dropVoiceNotHolder)
        let reason: String
        if h.senderShortId == localId {
          reason = Self.voiceDropSelfEcho
        } else if after.status == .IDLE && after.peerLastFloorSeq[senderHex]?.ended == true {
          reason = Self.voiceDropAfterStop
        } else if after.status == .TALKING || (after.status == .RECEIVING && after.holder?.shortId != h.senderShortId) {
          reason = Self.voiceDropNotHolderYet
        } else {
          reason = Self.voiceDropOtherNotHolder
        }
        voiceRxAccounting.recordDrop(reason)
      }
    }
  }

  public func hasRoomKey(_ roomId: UInt32) -> Bool { keyring.getCurrent(roomId: roomId) != nil }

  public func pttDown(roomId: UInt32, priority: UInt8? = nil, nowMs: Int64? = nil) {
    if localShortId == nil { return }
    let now = nowMs ?? clock.nowMs()
    let t = FloorReducer.reduce(getOrCreateRoomState(roomId), .pttDown(priority: priority), nowMs: now)
    floorStates[roomId] = t.state
    dispatch(roomId, t.effects, now)
  }

  public func pttUp(roomId: UInt32, nowMs: Int64? = nil) {
    guard let st = floorStates[roomId] else { return }
    let now = nowMs ?? clock.nowMs()
    let t = FloorReducer.reduce(st, .pttUp, nowMs: now)
    floorStates[roomId] = t.state
    dispatch(roomId, t.effects, now)
  }

  /// Seals and fans out one Opus frame while TALKING in `roomId`. False if not talking, no key,
  /// or the payload is too large.
  @discardableResult
  public func sendVoiceFrame(roomId: UInt32, opusBytes: [UInt8], nowMs: Int64? = nil) -> Bool {
    guard let shortId = localShortId, let st = floorStates[roomId], st.status == .TALKING else { return false }
    if opusBytes.count > ProtocolConstants.maxSecureVoicePayloadBytes { return false }
    guard var current = keyring.getCurrent(roomId: roomId) else {
      txNoKeyDrops += 1
      return false
    }
    defer { current.key.zeroize() }
    let seq = allocateNextTxSeq(roomId, PacketType.voice)
    let ts = voiceTimestamp[roomId] ?? 0
    voiceTimestamp[roomId] = ts &+ UInt32(ProtocolConstants.voiceSamplesPerFrame)
    let packet = VoicePacket(
      header: CommonHeader(flags: PacketFlags.secure, senderShortId: shortId, roomId: roomId, keyEpoch: current.keyEpoch, sessionId: sessionId),
      seq: seq, timestamp: ts, codec: AudioCodec.opus16kMono20ms, payload: opusBytes)
    guard let wire = try? sealer(.voice(packet), current.key, subkeyCache) else { return false }
    txVoicePackets += 1
    tap(wire, PacketType.voice, nil)
    fanOut(wire, repeat: 1, nowMs: nowMs ?? clock.nowMs())
    return true
  }

  /// Floor timeouts / heartbeats and peer expiry.
  public func onTick(nowMs: Int64? = nil) {
    let now = nowMs ?? clock.nowMs()
    if let table = peerTable, !table.pruneExpired(nowMs: now).isEmpty { emit(.peerChanged(table.snapshot())) }
    for room in floorStates.keys.sorted() {
      guard let st = floorStates[room], st.status != .IDLE else { continue }
      let t = FloorReducer.reduce(st, .tick, nowMs: now)
      floorStates[room] = t.state
      dispatch(room, t.effects, now)
    }
  }

  /// nil when every room is IDLE (no wake-ups), else at most 50 ms.
  public func nextTickDelayMs(nowMs: Int64? = nil) -> Int64? {
    let now = nowMs ?? clock.nowMs()
    var minDelay: Int64?
    for st in floorStates.values {
      guard let h = st.holder else { continue }
      let d: Int64
      switch st.status {
      case .IDLE: continue
      case .TALKING:
        let lastHb = st.lastHeartbeatSentMs ?? h.startedMs
        d = min(lastHb + st.config.heartbeatIntervalMs - now, h.startedMs + st.config.maxTalkMs - now)
      case .RECEIVING:
        d = h.lastHeardMs + st.config.watchdogMs - now
      }
      let c = min(max(d, 0), Self.maxActiveTickDelayMs)
      minDelay = minDelay.map { min($0, c) } ?? c
    }
    return minDelay
  }

  public func getStatsSnapshot() -> EngineStatsSnapshot {
    EngineStatsSnapshot(
      rxOk: rxOk, rxDropped: rxDropped, txVoicePackets: txVoicePackets, txFloorPackets: txFloorPackets,
      txDatagramsSent: txDatagramsSent, txSendErrors: txSendErrors, txNoKeyDrops: txNoKeyDrops,
      addressMismatches: (peerTable?.addressMismatches ?? 0) + fallbackAddressMismatches,
      sessionRotations: sessionRotations, peerCount: peerTable?.count ?? 0,
      replayTableSize: replayTable.count, subkeyCacheSize: subkeyCache.count)
  }

  public func emitStatsSnapshot() { emit(.stat(getStatsSnapshot())) }
  public func getRoomFloorState(_ roomId: UInt32) -> FloorState? { floorStates[roomId] }
  public func listRoomFloorStates() -> [FloorState] { floorStates.keys.sorted().compactMap { floorStates[$0] } }
  public func getVoiceRxStatsSnapshot() -> [VoiceRxSenderStatsSnapshot] { voiceRxStats.snapshot() }
  public func getVoiceRxAccountingSnapshot() -> VoiceRxAccountingSnapshot { voiceRxAccounting.snapshot() }

  public func clearVoiceRxStats() {
    voiceRxStats.clear()
    voiceRxAccounting.clear()
  }

  public func clearKeys() {
    keyring.clear()
    subkeyCache.clear()
    replayTable.clear()
    clearVoiceRxStats()
  }

  public func getPeersSnapshot() -> [PeerEntry] { peerTable?.snapshot() ?? [] }
  public var currentSessionId: UInt32 { sessionId }
  public var peerCount: Int { peerTable?.count ?? 0 }

  func setNextTxSeqForTest(roomId: UInt32, packetType: UInt8, nextSeq: UInt32) {
    txSeq[Stream(room: roomId, type: packetType)] = nextSeq
  }

  /// Sends an already-sealed packet tunnelled from another site to LAN peers, unchanged.
  public func relayToLan(_ wire: [UInt8], repeat count: Int, nowMs: Int64? = nil) {
    fanOut(wire, repeat: min(max(count, 1), 3), nowMs: nowMs ?? clock.nowMs())
  }

  private func getOrCreateRoomState(_ roomId: UInt32) -> FloorState {
    if let s = floorStates[roomId] { return s }
    let shortId = localShortId!
    let saved = floorSeqStore?.load(shortIdHex: ProtocolHelpers.bytesToHex(shortId), roomId: roomId)
    let s = FloorReducer.createInitialState(
      config: FloorConfig(roomId: roomId, localShortId: shortId, localPriority: defaultPriority),
      initialLocalFloorSeq: FloorSeqSeed.seed(for: saved))
    floorStates[roomId] = s
    return s
  }

  private func dispatch(_ room: UInt32, _ effects: [FloorEffect], _ now: Int64) {
    for e in effects {
      switch e {
      case .sendFloor(let a, let p, let fs, let r): sendFloor(room, a, p, fs, r, now)
      case .startCapture: emit(.startCapture(roomId: room))
      case .stopCapture: emit(.stopCapture(roomId: room))
      case .startPlayback(let h): emit(.startPlayback(roomId: room, holderShortId: h))
      case .stopPlayback: emit(.stopPlayback(roomId: room))
      case .emitBusy(let h): emit(.busy(roomId: room, holderShortId: h))
      case .emitFloorLost(let w): emit(.floorLost(roomId: room, winnerShortId: w))
      case .emitIdle: emit(.idle(roomId: room))
      }
    }
  }

  private func sendFloor(_ room: UInt32, _ action: UInt8, _ priority: UInt8, _ floorSeq: UInt16, _ repeatCount: Int, _ now: Int64) {
    guard let shortId = localShortId else { return }
    if action == FloorAction.start {
      floorSeqStore?.save(shortIdHex: ProtocolHelpers.bytesToHex(shortId), roomId: room, floorSeq: floorSeq)
    }
    guard var current = keyring.getCurrent(roomId: room) else {
      txNoKeyDrops += 1
      return
    }
    defer { current.key.zeroize() }
    // Seal once, send the same bytes `repeat` times (never reuse (subkey, nonce)).
    let seq = allocateNextTxSeq(room, PacketType.floor)
    let packet = FloorPacket(
      header: CommonHeader(flags: PacketFlags.secure, senderShortId: shortId, roomId: room, keyEpoch: current.keyEpoch, sessionId: sessionId),
      action: action, priority: priority, floorSeq: floorSeq, seq: seq)
    guard let wire = try? sealer(.floor(packet), current.key, subkeyCache) else {
      return dropped(Self.dropInternalError)
    }
    txFloorPackets += 1
    tap(wire, PacketType.floor, nil)
    fanOut(wire, repeat: max(repeatCount, 1), nowMs: now)
  }

  private func tap(_ bytes: [UInt8], _ type: UInt8, _ source: String?) {
    packetTap?(bytes, type, source)
  }

  private func fanOut(_ wire: [UInt8], repeat count: Int, nowMs: Int64) {
    guard let peers = peerTable?.livePeers(nowMs: nowMs), !peers.isEmpty else { return }
    for _ in 0..<count {
      for p in peers {
        switch udpOut.send(ip: p.ip, port: p.udpPort, bytes: wire) {
        case .ok: txDatagramsSent += 1
        case .err: txSendErrors += 1
        }
      }
    }
  }

  private func allocateNextTxSeq(_ room: UInt32, _ type: UInt8) -> UInt32 {
    let k = Stream(room: room, type: type)
    var seq = txSeq[k] ?? 0
    if PacketCrypto.needsSessionRotation(seq) {
      rotateSession()
      seq = 0
    }
    txSeq[k] = seq &+ 1
    return seq
  }

  private func rotateSession() {
    let prev = sessionId
    var next = drawRandomU32()
    var attempts = 0
    while next == prev && attempts < 16 {
      next = drawRandomU32()
      attempts += 1
    }
    if next == prev { next = prev &+ 1 }
    sessionId = next
    txSeq.removeAll()
    sessionRotations += 1
  }

  private func drawRandomU32() -> UInt32 {
    let b = random.bytes(4)
    precondition(b.count == 4, "EngineRandom.bytes(4) returned the wrong length")
    return readU32BE(b, 0)
  }

  private func dropped(_ reason: String) { rxDropped[reason, default: 0] += 1 }
  private func emit(_ e: EngineSinkEvent) { sink.onEvent(e) }
}
