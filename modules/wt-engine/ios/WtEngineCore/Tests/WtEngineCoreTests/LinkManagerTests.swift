// Link caps, deadlines, keepalive and attacks (twin of TcpLinkRelayAndLivenessTest.kt), plus the
// small helpers around the sockets.
import XCTest

@testable import WtEngineCore

private func frame(_ type: UInt8, _ bodySize: Int) -> [UInt8] {
  SessionFrames.buildSessionHeader(type: type, bodyLen: bodySize) + [UInt8](repeating: 3, count: bodySize)
}
private let hs1 = frame(SessionFrameType.hs1, SessionConstants.hs1BodySize)
private let hs2 = frame(SessionFrameType.hs2, SessionConstants.hs2FixedOverhead + 180)
private let hs3 = frame(SessionFrameType.hs3, SessionConstants.hs3FixedOverhead + 180)
private let k1 = [UInt8](repeating: 1, count: 32)
private let k2 = [UInt8](repeating: 2, count: 32)
private let peerX = String(repeating: "ab", count: 32)

/// Hands raw streams to one manager.
private final class RawTcp: TcpTransport {
  let lan = FakeLan()
  var onAccept: ((ByteStream) -> Void)?
  var localPort = 0
  var isAlive = true
  var onDead: (() -> Void)?
  var nextDial: FakeStream?
  func listen(port: Int, onReady: @escaping (Int?) -> Void, onAccept: @escaping (ByteStream) -> Void) {
    localPort = port
    self.onAccept = onAccept
    lan.queue.post { onReady(port) }
  }
  func dial(host: String, port: Int, lanOnly: Bool) -> ByteStream { nextDial! }
  func stopListening() { onAccept = nil }
}

final class LinkManagerTests: XCTestCase {
  private var net: RawTcp!
  private var m: TcpLinkManager!
  private var events: [TcpManagerEvent] = []
  /// The manager's ends of the connections (it drops them on close; the tests look at them after).
  private var locals: [FakeStream] = []
  private var q: FakeQueue { net.lan.queue }

  override func setUp() {
    net = RawTcp()
    events = []
    locals = []
    m = TcpLinkManager(queue: net.lan.queue, clock: net.lan.queue, transport: net, keepaliveIdleMs: 1_000) { [unowned self] in
      events.append($0)
    }
    m.start(port: 1) { _ in }
  }

  /// A connection from outside; returns the remote end.
  private func incoming() -> FakeStream {
    let (local, remote) = FakeStream.pair(net.lan)
    locals.append(local)
    net.onAccept!(local)
    remote.receive(maxBytes: 1 << 20) { _ in }
    q.run(5)
    return remote
  }

  private func lastLinkId() -> String {
    for e in events.reversed() { if case .linkOpened(let id, _, _) = e { return id } }
    return ""
  }

  private func push(_ s: FakeStream, _ b: [UInt8]) {
    s.send(b) { _ in }
    q.run(5)
  }

  private func closedReasons() -> [String] {
    events.compactMap { if case .linkClosed(_, let r, _, _) = $0 { return r } else { return nil } }
  }

  private func messages() -> [[UInt8]] {
    events.compactMap { if case .messageReceived(_, let b) = $0 { return b } else { return nil } }
  }

  /// An established incoming link and the channel of the remote end.
  private func established(peer: String = peerX) -> (id: String, remote: FakeStream, channel: SecureChannel) {
    let remote = incoming()
    let id = lastLinkId()
    push(remote, hs1)
    XCTAssertEqual(m.sendHandshakeFrame(linkId: id, frame: hs2), .ok)
    push(remote, hs3)
    XCTAssertEqual(m.setSessionKeys(linkId: id, role: .responder, sendKey: k1, recvKey: k2, peerIdHex: peer), .ok)
    q.run(5)
    return (id, remote, SecureChannel(sendKey: k2, recvKey: k1))
  }

  private func sealed(_ c: SecureChannel, _ b: [UInt8]) -> [UInt8] {
    guard case .success(let f) = c.seal(b) else { return [] }
    return f.flatMap { $0 }
  }

  /// A fast peer sends HS3 and its first record in one segment, before JS has the keys.
  func testRecordRightAfterHs3WaitsForTheKeys() {
    let remote = incoming()
    let id = lastLinkId()
    let c = SecureChannel(sendKey: k2, recvKey: k1)
    push(remote, hs1)
    push(remote, hs3 + sealed(c, [1, 77]))
    push(remote, sealed(c, [1, 78]))
    XCTAssertEqual(messages(), [])
    XCTAssertEqual(m.setSessionKeys(linkId: id, role: .responder, sendKey: k1, recvKey: k2), .ok)
    q.run(5)
    XCTAssertEqual(messages(), [[77], [78]])
  }

  /// The same on the initiator: the responder answers HS3 before JS installed the keys here.
  func testInitiatorWaitsForTheKeysAfterHs2() {
    let (local, remote) = FakeStream.pair(net.lan)
    net.nextDial = local
    guard case .ok(let id) = m.connect(host: "h", port: 1, claimedPeerIdHex: peerX, lanOnly: true) else { return XCTFail("connect") }
    XCTAssertEqual(m.sendHandshakeFrame(linkId: id, frame: hs1), .err("INVALID_PHASE"), "not connected yet")
    q.run(5)
    XCTAssertEqual(m.sendHandshakeFrame(linkId: id, frame: hs1), .ok)
    push(remote, hs2)
    XCTAssertEqual(m.sendHandshakeFrame(linkId: id, frame: hs3), .ok)
    let c = SecureChannel(sendKey: k2, recvKey: k1)
    push(remote, sealed(c, [1, 5]))
    XCTAssertEqual(closedReasons(), [])
    XCTAssertEqual(m.setSessionKeys(linkId: id, role: .responder, sendKey: k1, recvKey: k2), .err("INVALID_ROLE"))
    XCTAssertEqual(m.setSessionKeys(linkId: id, role: .initiator, sendKey: k1, recvKey: k2), .ok)
    q.run(5)
    XCTAssertEqual(messages(), [[5]])
  }

  func testHandshakeFramesInSmallPiecesAndBadOnes() {
    let remote = incoming()
    for byte in hs1 { push(remote, [byte]) }
    XCTAssertEqual(events.filter { if case .handshakeFrame(_, hs1) = $0 { return true } else { return false } }.count, 1)
    let id = lastLinkId()
    XCTAssertEqual(m.sendHandshakeFrame(linkId: id, frame: [16]), .err("INVALID_FRAME"))
    XCTAssertEqual(m.sendHandshakeFrame(linkId: id, frame: frame(SessionFrameType.record, 20)), .err("INVALID_FRAME"))
    XCTAssertEqual(m.sendMessage(linkId: id, message: [1]), .err("INVALID_PHASE"))
    push(remote, frame(SessionFrameType.record, 20))
    XCTAssertEqual(closedReasons(), ["BAD_TYPE"])
    XCTAssertEqual(m.stats().closedFatal, 1)
  }

  func testHandshakeDeadline() {
    let remote = incoming()
    q.run(9_000)
    push(remote, hs1) // progress does not extend it
    XCTAssertEqual(closedReasons(), [])
    q.run(1_100)
    XCTAssertEqual(closedReasons(), ["HANDSHAKE_TIMEOUT"])
    XCTAssertEqual(m.stats().closedTimeout, 1)
    XCTAssertTrue(remote.other!.closed)
  }

  func testConnectFailureAndTimeout() {
    let (refused, _) = FakeStream.pair(net.lan)
    refused.opens = false
    net.nextDial = refused
    _ = m.connect(host: "h", port: 1, claimedPeerIdHex: peerX, lanOnly: true)
    q.run(5)
    XCTAssertEqual(closedReasons(), ["CONNECT_FAILED"])

    net.lan.tcpDelayMs = 60_000
    let (silent, _) = FakeStream.pair(net.lan)
    net.nextDial = silent
    _ = m.connect(host: "h", port: 1, claimedPeerIdHex: peerX, lanOnly: true)
    q.run(4_900)
    XCTAssertEqual(closedReasons().count, 1)
    q.run(200)
    XCTAssertEqual(closedReasons(), ["CONNECT_FAILED", "CONNECT_FAILED"])
    XCTAssertEqual(m.stats().activeLinks, 0)
    XCTAssertEqual(m.connect(host: "", port: 1, claimedPeerIdHex: peerX, lanOnly: true), .err("CONNECT_FAILED"))
  }

  func testCaps() {
    let four = (0..<4).map { _ in incoming() }
    XCTAssertTrue(incoming().other!.closed, "a fifth handshake is refused")
    XCTAssertEqual(events.last, .linkRejected(reason: "HANDSHAKE_CAP_REACHED"))
    for s in four { s.close() }
    q.run(5)
    for i in 0..<16 { _ = established(peer: String(format: "%064x", i)) }
    XCTAssertEqual(m.stats().establishedLinks, 16)
    XCTAssertTrue(incoming().other!.closed)
    XCTAssertEqual(events.last, .linkRejected(reason: "LINK_CAP_REACHED"))
  }

  func testNewerLinkOfTheSamePeerReplacesTheOlder() {
    let old = established()
    let new = established()
    XCTAssertEqual(closedReasons(), ["REPLACED_BY_NEWER_LINK"])
    XCTAssertEqual(m.sendMessage(linkId: old.id, message: []), .err("LINK_NOT_FOUND"))
    XCTAssertEqual(m.sendMessage(linkId: new.id, message: []), .ok)
    XCTAssertEqual(m.stats().duplicateLinksClosed, 1)
    // The old link closes before the new one counts as open.
    let order = events.compactMap { e -> String? in
      switch e {
      case .linkClosed(let id, _, _, _): return "closed " + id
      case .linkEstablished(let id, _): return "open " + id
      default: return nil
      }
    }
    XCTAssertEqual(order, ["open " + old.id, "closed " + old.id, "open " + new.id])
  }

  func testTamperedDuplicatedAndSkippedRecordsCloseTheLink() {
    for mode in 0..<4 {
      events = []
      let l = established()
      let first = sealed(l.channel, [1, 1])
      let second = sealed(l.channel, [1, 2])
      switch mode {
      case 0:
        var bad = first
        bad[bad.count - 1] ^= 1
        push(l.remote, bad)
      case 1: push(l.remote, first + first)
      case 2: push(l.remote, second)
      default: push(l.remote, sealed(l.channel, [9])) // also out of order, and an unknown tag
      }
      XCTAssertEqual(closedReasons(), ["RECORD_FATAL"], "mode \(mode)")
      XCTAssertEqual(messages().count, mode == 1 ? 1 : 0)
    }
    events = []
    let l = established()
    push(l.remote, sealed(l.channel, [9]))
    XCTAssertEqual(closedReasons(), ["RECORD_FATAL"], "unknown inner tag")
  }

  func testKeepalive() {
    let l = established()
    let before = l.remote.other!.sent.count
    q.run(1_050)
    let ping = l.remote.other!.sent[before]
    XCTAssertEqual(ping.count, 24)
    guard case .opened([0]) = l.channel.open(ping) else { return XCTFail("not a ping") }
    push(l.remote, sealed(l.channel, [2]))
    q.run(900)
    XCTAssertEqual(closedReasons(), [], "the pong counts as life")
    q.run(1_200)
    XCTAssertEqual(closedReasons(), ["KEEPALIVE_TIMEOUT"])

    let l2 = established()
    push(l2.remote, sealed(l2.channel, [0]))
    guard case .opened([2])? = l2.remote.other!.sent.last.map(l2.channel.open) else { return XCTFail("no pong") }
    XCTAssertEqual(messages(), [], "keepalives never reach the app")
  }

  /// On one-way traffic the silent peer must still be asked, and kept when it answers.
  func testOneWayTrafficKeepsTheLink() {
    let l = established()
    var seen = l.remote.other!.sent.count
    for _ in 0..<40 {
      XCTAssertEqual(m.sendMessage(linkId: l.id, message: [1]), .ok)
      q.run(200)
      let sent = l.remote.other!.sent
      for f in sent[seen...] { if case .opened([0]) = l.channel.open(f) { push(l.remote, sealed(l.channel, [2])) } }
      seen = sent.count
    }
    XCTAssertEqual(closedReasons(), [])
  }

  func testFullWriteQueueSealsNothing() {
    let l = established()
    l.remote.other!.stalled = true
    for _ in 0..<62 { XCTAssertEqual(m.sendMessage(linkId: l.id, message: [1]), .ok) }
    let big = [UInt8](repeating: 1, count: 40_000) // three fragments
    XCTAssertEqual(m.sendMessage(linkId: l.id, message: big), .err("WRITE_QUEUE_FULL"))
    XCTAssertEqual(m.sendMessage(linkId: l.id, message: [1]), .ok)
    XCTAssertEqual(m.sendMessage(linkId: l.id, message: [1]), .ok)
    XCTAssertEqual(m.sendMessage(linkId: l.id, message: [1]), .err("WRITE_QUEUE_FULL"))
    for f in l.remote.other!.sent.suffix(64) {
      guard case .opened = l.channel.open(f) else { return XCTFail("a gap in the record counter") }
    }
  }

  func testJunkStreamsNeverTrap() {
    let rng = Prng(5)
    for i in 0..<400 {
      let l = i % 2 == 0 ? established().remote : incoming()
      for _ in 0..<4 {
        var b = rng.bytes(rng.int(300))
        if rng.int(2) == 0 { b = Array([UInt8(16 + rng.int(5)), 1, 0, 0] + b) }
        l.send(b) { _ in }
      }
      q.run(5)
      m.closeAll(reason: "NEXT")
      q.run(5)
    }
    XCTAssertEqual(m.stats().activeLinks, 0)
  }

  func testStopClosesEverythingSilently() {
    let l = established()
    _ = incoming()
    events = []
    m.stop()
    q.run(20_000)
    XCTAssertEqual(events, [])
    XCTAssertTrue(l.remote.other!.closed)
    XCTAssertEqual(m.stats().activeLinks, 0)
    XCTAssertEqual(q.pendingTimers, 0)
  }
}

final class NetToolsTests: XCTestCase {
  func testTxtRecord() {
    let rec = DiscoveryCodec.build(peerId: k1, teamId: k2, udpPort: 50005, tcpPort: 50015)
    let bytes = TxtRecord.encode(DiscoveryCodec.encode(rec))
    XCTAssertEqual(Array(bytes.prefix(4)), [3] + Array("v=1".utf8))
    let back = TxtRecord.decode(bytes).map(DiscoveryCodec.decode)
    XCTAssertEqual(back, .success(rec))

    XCTAssertNil(TxtRecord.decode([5, 1]))
    XCTAssertEqual(TxtRecord.decode([0, 0])?.count, 0)
    let odd = TxtRecord.decode([2, 0x3D, 0x41, 1, 0x62, 2, 0x63, 0x3D])!
    XCTAssertEqual(odd.map(\.0), ["b", "c"])
    XCTAssertNil(odd[0].1)
    XCTAssertEqual(odd[1].1, [])
    let rng = Prng(3)
    for _ in 0..<5_000 { _ = TxtRecord.decode(rng.bytes(rng.int(80))).map(DiscoveryCodec.decode) }
  }

  func testPeerDirectory() {
    let d = PeerDirectory()
    XCTAssertFalse(d.resolved(name: "wt-1", peerIdHex: "p"))
    XCTAssertFalse(d.resolved(name: "wt-1", peerIdHex: "p"))
    XCTAssertTrue(d.resolved(name: "wt-2", peerIdHex: "p"), "the phone restarted")
    XCTAssertNil(d.lost(name: "wt-1"), "the old name going away is not a loss")
    XCTAssertEqual(d.lost(name: "wt-2"), "p")
    XCTAssertNil(d.lost(name: "wt-2"))
    XCTAssertFalse(d.resolved(name: "wt-3", peerIdHex: "p"))
    XCTAssertFalse(d.resolved(name: "wt-3", peerIdHex: "q"))
    XCTAssertEqual(d.lost(name: "wt-3"), "q")
  }

  func testBrowseTracker() {
    var t = BrowseTracker()
    t.added("x", interface: 1)
    t.added("x", interface: 2)
    XCTAssertFalse(t.removed("x", interface: 1))
    XCTAssertTrue(t.removed("x", interface: 2))
    XCTAssertFalse(t.removed("x", interface: 2))
  }

  func testLanAddress() {
    XCTAssertEqual(
      LanAddress.pick([("lo0", "127.0.0.1"), ("pdp_ip0", "100.64.1.1"), ("bridge100", "172.20.10.1"), ("en0", "192.168.1.5")]),
      "192.168.1.5")
    XCTAssertEqual(LanAddress.pick([("en0", "169.254.3.3"), ("bridge100", "172.20.10.1")]), "172.20.10.1")
    XCTAssertNil(LanAddress.pick([("pdp_ip0", "10.1.1.1"), ("utun3", "10.8.0.2"), ("lo0", "127.0.0.1")]))
  }

  /// `UInt32(someDouble)` traps on values JS can easily produce.
  func testJsNumbersNeverTrap() {
    let bad: [Any] = [Double.nan, Double.infinity, -Double.infinity, -1.0, 1e300, 4_294_967_296.0, "7", NSNull(), [1]]
    for v in bad { XCTAssertNil(JsArgs(["roomId": v]).room(), "\(v)") }
    XCTAssertEqual(JsArgs(["roomId": 4_294_967_295.0]).room(), UInt32.max)
    XCTAssertEqual(JsArgs(["roomId": 7]).room(), 7)
    XCTAssertEqual(JsArgs(["roomId": 7.9]).int("roomId"), 7)
    XCTAssertTrue(JsArgs([:]).isNull("x"))
    XCTAssertTrue(JsArgs(["x": NSNull()]).isNull("x"))
    XCTAssertTrue(JsArgs(["x": Optional<Any>.none as Any]).isNull("x"))
    XCTAssertFalse(JsArgs(["x": 0]).isNull("x"))
    XCTAssertEqual(JsArgs(["l": ["a", 1, "b"] as [Any]]).strings("l"), ["a", "b"])
    XCTAssertEqual(JsArgs(["l": [["host": "h"] as JsMap, 3] as [Any]]).maps("l").map { $0.string("host") }, ["h"])
  }

  func testFloorSeqStore() {
    let s = FakeSettings()
    let store = SettingsFloorSeqStore(s)
    XCTAssertNil(store.load(shortIdHex: "aa", roomId: 1))
    store.save(shortIdHex: "aa", roomId: 1, floorSeq: 65_535)
    XCTAssertEqual(store.load(shortIdHex: "aa", roomId: 1), 65_535)
    XCTAssertNil(store.load(shortIdHex: "aa", roomId: 2))
    s.stored = s.stored.mapValues { _ in 70_000 }
    XCTAssertNil(store.load(shortIdHex: "aa", roomId: 1), "a damaged value is not trusted")
  }
}
