// Port of SimNetwork.kt and the main EngineSimTest.kt scenarios: three engines on a virtual-time
// lossy network, plus hostile input. Swift traps instead of throwing, so a bad index or an
// overflow in a parser would crash the app: the fuzz tests here must simply finish.
import XCTest

@testable import WtEngineCore

/// SplitMix64, same sequence as the Kotlin SeededPrng.
final class Prng: EngineRandom {
  private var state: UInt64
  init(_ seed: UInt64) { state = seed }

  func next() -> UInt64 {
    state &+= 0x9E37_79B9_7F4A_7C15
    var z = state
    z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
    z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
    return z ^ (z >> 31)
  }

  func int(_ bound: Int) -> Int { Int((next() >> 1) % UInt64(bound)) }
  func range(_ lo: Int64, _ hi: Int64) -> Int64 { lo + Int64((next() >> 1) % UInt64(hi - lo + 1)) }
  func double() -> Double { Double(next() >> 11) / Double(UInt64(1) << 53) }
  func bytes(_ n: Int) -> [UInt8] { (0..<n).map { _ in UInt8(truncatingIfNeeded: next()) } }
}

final class SimNetwork: EngineClock {
  final class Node: UdpOut, EngineSink {
    let ip: String
    let peerId: [UInt8]
    unowned let net: SimNetwork
    var core: EngineCore!
    var events: [EngineSinkEvent] = []
    var sealedPairs = Set<String>()
    var duplicateNonce = false
    var shortId: [UInt8] { Array(peerId.prefix(8)) }

    init(_ ip: String, _ peerId: [UInt8], _ net: SimNetwork) {
      self.ip = ip
      self.peerId = peerId
      self.net = net
    }

    func send(ip dst: String, port: Int, bytes: [UInt8]) -> UdpSendResult { net.onSend(ip, dst, bytes) }
    func onEvent(_ event: EngineSinkEvent) { events.append(event) }

    var voice: [[UInt8]] {
      events.compactMap { if case .voicePayload(_, _, _, _, let b) = $0 { return b } else { return nil } }
    }
    var floor: FloorState? { core.getRoomFloorState(SimNetwork.room) }
  }

  private struct Scheduled {
    let at: Int64
    let order: Int
    let src: String
    let dst: String
    let bytes: [UInt8]
  }

  static let room: UInt32 = 100
  let prng: Prng
  let key: [UInt8]
  let team: [UInt8]
  var now: Int64 = 1_000
  var loss = 0.0
  var dup = 0.0
  var minDelay: Int64 = 1
  var maxDelay: Int64 = 8
  var maxDropsSamePacket: Int?
  var failDst: String?
  var dropIf: (([UInt8]) -> Bool)?
  var tx = 0
  var dropped = 0
  var nodes: [Node] = []
  private var queue: [Scheduled] = []
  private var order = 0
  private var drops: [String: Int] = [:]

  init(seed: Int) {
    prng = Prng(UInt64(seed) &* 0x9E37_79B9 &+ 1)
    key = (0..<32).map { UInt8(truncatingIfNeeded: seed * 13 + $0 + 7) }
    team = (0..<32).map { UInt8(truncatingIfNeeded: seed * 31 + $0) }
    // First bytes 0x7F / 0x80 / 0x90 also check the unsigned tie-break.
    for (i, first) in [UInt8(0x7F), 0x80, 0x90].enumerated() {
      var id = (0..<32).map { UInt8(truncatingIfNeeded: (seed + i + 1) * 17 + $0) }
      id[0] = first
      let n = Node("10.0.0.\(i + 1)", id, self)
      n.core = EngineCore(
        udpOut: n, clock: self, random: Prng(prng.next()), sink: n,
        sealer: { [unowned n] packet, roomKey, cache in
          let h = packet.header
          let sub = PacketCrypto.derivePacketSubkey(
            roomKey: roomKey, type: packet.type, roomId: h.roomId, keyEpoch: h.keyEpoch, senderShortId: h.senderShortId,
            sessionId: h.sessionId)
          if !n.sealedPairs.insert("\(toHex(sub)):\(packet.seq)").inserted { n.duplicateNonce = true }
          return try PacketCrypto.sealPacket(packet, roomKey: roomKey, subkeyCache: cache)
        })
      n.core.setLocalIdentity(peerId: id, shortId: Array(id.prefix(8)), teamId: team)
      nodes.append(n)
    }
    for a in nodes {
      let rec = DiscoveryCodec.build(peerId: a.peerId, teamId: team, udpPort: 50005, tcpPort: 50015)
      for b in nodes where b !== a { b.core.onPeerDiscovered(rec, ip: a.ip, nowMs: now) }
      a.core.setRoomKey(roomId: Self.room, keyEpoch: 0, key: key)
    }
  }

  func nowMs() -> Int64 { now }

  func onSend(_ src: String, _ dst: String, _ bytes: [UInt8]) -> UdpSendResult {
    if dst == failDst { return .err("EHOSTUNREACH") }
    tx += 1
    if dropIf?(bytes) == true { return .ok }
    if loss > 0 {
      let k = "\(src)>\(dst):\(toHex(bytes))"
      let prior = drops[k] ?? 0
      if prng.double() < loss && prior < maxDropsSamePacket ?? .max {
        drops[k] = prior + 1
        dropped += 1
        return .ok
      }
      drops[k] = 0
    }
    let delay = prng.range(minDelay, maxDelay)
    enqueue(delay, src, dst, bytes)
    if dup > 0 && prng.double() < dup { enqueue(delay + prng.range(0, maxDelay), src, dst, bytes) }
    return .ok
  }

  private func enqueue(_ delay: Int64, _ src: String, _ dst: String, _ bytes: [UInt8]) {
    queue.append(Scheduled(at: now + delay, order: order, src: src, dst: dst, bytes: bytes))
    order += 1
  }

  func advance(_ ms: Int64) {
    let target = now + ms
    while true {
      let ticks = nodes.compactMap { $0.core.nextTickDelayMs(nowMs: now) }.map { now + max(1, $0) }
      guard let next = (queue.map(\.at) + ticks).min(), next <= target else { break }
      now = next
      while let i = queue.indices.filter({ queue[$0].at <= now }).min(by: {
        (queue[$0].at, queue[$0].order) < (queue[$1].at, queue[$1].order)
      }) {
        let p = queue.remove(at: i)
        nodes.first { $0.ip == p.dst }?.core.onDatagram(srcIp: p.src, srcPort: 50005, bytes: p.bytes, nowMs: now)
      }
      for n in nodes { n.core.onTick(nowMs: now) }
    }
    now = target
  }

  func drain(_ extra: Int64) { advance((queue.map(\.at).max() ?? now) - now + extra) }
  var anyNonceReuse: Bool { nodes.contains { $0.duplicateNonce } }
}

final class EngineSimTests: XCTestCase {
  private let seeds = 200
  private let room = SimNetwork.room

  func testVoiceDeliveredOnceInOrderWithDuplicates() {
    for seed in 1...seeds {
      let net = SimNetwork(seed: seed)
      net.dup = 0.25
      let (a, b, c) = (net.nodes[0], net.nodes[1], net.nodes[2])
      a.core.pttDown(roomId: room)
      net.advance(20)
      let payloads = (0..<5).map { f in (0..<60).map { UInt8(truncatingIfNeeded: seed + f * 19 + $0) } }
      for p in payloads {
        XCTAssertTrue(a.core.sendVoiceFrame(roomId: room, opusBytes: p))
        net.advance(20)
      }
      net.drain(50)
      for n in [b, c] {
        XCTAssertEqual(n.floor?.status, .RECEIVING, "seed \(seed)")
        XCTAssertEqual(n.floor?.holder?.shortId, a.shortId, "seed \(seed)")
        XCTAssertEqual(n.voice, payloads, "seed \(seed)")
      }
      a.core.pttUp(roomId: room)
      net.drain(50)
      XCTAssertTrue(net.nodes.allSatisfy { $0.floor?.status == .IDLE }, "seed \(seed)")
      XCTAssertFalse(net.anyNonceReuse)
    }
  }

  func testContentionConvergesWith20PercentLoss() {
    var tx = 0
    var dropped = 0
    for seed in 1...seeds {
      for aFirst in [true, false] {
        let net = SimNetwork(seed: seed * 2 + (aFirst ? 0 : 1))
        net.loss = 0.2
        net.dup = 0.1
        net.minDelay = 20
        net.maxDelay = 45
        net.maxDropsSamePacket = 2 // 20% loss must not become a full partition
        let (a, b, c) = (net.nodes[0], net.nodes[1], net.nodes[2])
        (aFirst ? a : b).core.pttDown(roomId: room)
        net.advance(net.prng.range(1, 15))
        (aFirst ? b : a).core.pttDown(roomId: room)
        net.drain(150)
        XCTAssertEqual(a.floor?.status, .TALKING, "seed \(seed) aFirst \(aFirst)")
        for n in [b, c] {
          XCTAssertEqual(n.floor?.status, .RECEIVING, "seed \(seed) aFirst \(aFirst)")
          XCTAssertEqual(n.floor?.holder?.shortId, a.shortId, "seed \(seed) aFirst \(aFirst)")
        }
        XCTAssertTrue(b.events.contains(.floorLost(roomId: room, winnerShortId: a.shortId)), "seed \(seed)")
        XCTAssertFalse(net.anyNonceReuse)
        tx += net.tx
        dropped += net.dropped
      }
    }
    let observed = Double(dropped) / Double(tx)
    XCTAssertTrue((0.14...0.26).contains(observed), "observed loss \(observed)")
  }

  func testWatchdogReleasesWhenEveryStopIsLost() {
    for seed in 1...seeds {
      let net = SimNetwork(seed: seed + 1000)
      net.maxDelay = 10
      net.dropIf = { $0.count > 21 && $0[2] == PacketType.floor && $0[21] == FloorAction.stop }
      let (a, b, c) = (net.nodes[0], net.nodes[1], net.nodes[2])
      a.core.pttDown(roomId: room)
      net.advance(40)
      XCTAssertTrue(a.core.sendVoiceFrame(roomId: room, opusBytes: [UInt8](repeating: 0x11, count: 40)))
      net.advance(30)
      a.core.pttUp(roomId: room)
      net.advance(500)
      XCTAssertEqual(a.floor?.status, .IDLE)
      for n in [b, c] { XCTAssertEqual(n.floor?.status, .RECEIVING, "seed \(seed)") }
      net.advance(1_150)
      for n in [b, c] {
        XCTAssertEqual(n.floor?.status, .IDLE, "seed \(seed)")
        XCTAssertTrue(n.events.contains(.stopPlayback(roomId: room)))
      }
    }
  }

  func testOneFailingPeerDoesNotStopTheOthers() {
    let net = SimNetwork(seed: 7001)
    net.failDst = "10.0.0.2"
    let (a, b, c) = (net.nodes[0], net.nodes[1], net.nodes[2])
    a.core.pttDown(roomId: room)
    net.advance(20)
    XCTAssertTrue(a.core.sendVoiceFrame(roomId: room, opusBytes: [5, 6, 7]))
    net.drain(50)
    XCTAssertEqual(b.floor?.status, .IDLE)
    XCTAssertEqual(c.voice, [[5, 6, 7]])
    XCTAssertEqual(a.core.getStatsSnapshot().txSendErrors, 4) // 3 START + 1 VOICE
    XCTAssertEqual(a.core.getStatsSnapshot().txDatagramsSent, 4)
  }

  func testRandomAndMutatedDatagramsNeverTrap() {
    let net = SimNetwork(seed: 8001)
    let b = net.nodes[1]
    let prng = Prng(0x5754_5349_4D5F_0011)
    for i in 0..<10_000 {
      b.core.onDatagram(srcIp: "10.0.9.\(i % 250)", srcPort: 50000 + i % 1000, bytes: prng.bytes(prng.int(1300)))
    }
    // Valid headers with one changed byte, or cut short: they get past the first checks.
    let h = CommonHeader(flags: 1, senderShortId: net.nodes[0].shortId, roomId: room, keyEpoch: 0, sessionId: 5)
    let voice = try! PacketCrypto.sealPacket(
      .voice(VoicePacket(header: h, seq: 1, timestamp: 0, codec: 1, payload: prng.bytes(60))), roomKey: net.key)
    let floor = try! PacketCrypto.sealPacket(
      .floor(FloorPacket(header: h, action: 1, priority: 0, floorSeq: 1, seq: 1)), roomKey: net.key)
    for i in 0..<5_000 {
      var p = i % 2 == 0 ? voice : floor
      if i % 4 < 2 { p[prng.int(p.count)] ^= UInt8(1 + prng.int(255)) } else { p = Array(p.prefix(prng.int(p.count))) }
      b.core.onDatagram(srcIp: "10.0.0.1", srcPort: 50005, bytes: p)
    }
    XCTAssertEqual(b.floor?.status, .IDLE)
    XCTAssertEqual(b.core.getStatsSnapshot().rxOk, 0)
    XCTAssertEqual(b.core.getStatsSnapshot().rxDropped.values.reduce(0, +), 15_000)
  }

  func testFloodRespectsEveryTableCap() {
    let net = SimNetwork(seed: 9001)
    let b = net.nodes[1]
    let prng = Prng(0x5754_464C_4F4F_0012)
    for i in 0..<5_000 {
      let h = CommonHeader(
        flags: 1, senderShortId: prng.bytes(8), roomId: room, keyEpoch: 0, sessionId: UInt32(truncatingIfNeeded: prng.next()))
      let p: ProtocolPacket =
        i % 2 == 0
        ? .voice(VoicePacket(header: h, seq: 1, timestamp: 0, codec: 1, payload: [1, 2, 3, 4]))
        : .floor(FloorPacket(header: h, action: FloorAction.heartbeat, priority: 0, floorSeq: 1, seq: 1))
      b.core.onDatagram(srcIp: "10.1.\(i / 256).\(i % 256)", srcPort: 50005, bytes: try! PacketCrypto.sealPacket(p, roomKey: net.key))
    }
    let s = b.core.getStatsSnapshot()
    XCTAssertEqual(s.rxOk, 5_000)
    XCTAssertEqual(s.subkeyCacheSize, 512)
    XCTAssertEqual(s.replayTableSize, 1024)
    XCTAssertEqual(s.peerCount, 2) // a UDP flood never adds peers
  }

  func testRandomStreamBytesNeverTrap() {
    let prng = Prng(0x5754_5354_5245_414D)
    let key = [UInt8](repeating: 9, count: 32)
    for i in 0..<5_000 {
      var junk = prng.bytes(prng.int(400))
      // Half start with a plausible header so the length checks are reached.
      if i % 2 == 0 && junk.count > 6 {
        junk[0] = UInt8(16 + prng.int(4))
        junk[1] = 1
        junk[2] = 0
        junk[3] = 0
        junk[4] = UInt8(prng.int(2))
      }
      _ = FrameAssembler(initialPhase: i % 3 == 0 ? .handshake : .established).push(junk)
      _ = SessionFrames.decodeSessionFrame(junk)
      _ = SecureChannel(sendKey: key, recvKey: key).open(junk)
      _ = WsFrameReader().push(junk)
      _ = WsFrameReader().push([0x82, 0x80 | UInt8(prng.int(128))] + junk)
      _ = MapFileProbe.probePmtiles(Array("PMTiles".utf8) + [3] + junk)
      _ = DiscoveryCodec.decode([("v", [0x31]), ("pid", junk), ("udp", Array(junk.prefix(6))), ("tcp", junk), ("tag", junk)])
    }
  }
}
