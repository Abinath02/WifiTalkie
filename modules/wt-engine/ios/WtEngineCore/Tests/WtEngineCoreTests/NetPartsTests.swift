import XCTest

@testable import WtEngineCore

final class NetPartsTests: XCTestCase {
  private let tag = "0123456789abcdef"
  private func pid(_ b: UInt8) -> String { String(repeating: String(format: "%02x", b), count: 32) }
  private func rec(_ b: UInt8, udp: Int = 50005, tag t: String? = nil) -> DiscoveryRecord {
    DiscoveryRecord(peerIdHex: pid(b), udpPort: udp, tcpPort: 50015, teamTagHex: t ?? tag)
  }

  func testDiscoveryRoundTripAndHostileInput() throws {
    let team = [UInt8](repeating: 0x11, count: 32)
    let r = DiscoveryCodec.build(peerId: [UInt8](repeating: 0xAB, count: 32), teamId: team, udpPort: 50005, tcpPort: 50015)
    XCTAssertEqual(r.shortIdHex, "abababababababab")
    XCTAssertEqual(r.teamTagHex, toHex(Array(Hkdf.sha256(Array("WT1/disc".utf8) + team).prefix(8))))
    let attrs = DiscoveryCodec.encode(r).map { ($0.0, Optional($0.1)) }
    XCTAssertEqual(try DiscoveryCodec.decode(attrs).get(), r)

    func with(_ k: String, _ v: String?) -> [(String, [UInt8]?)] {
      attrs.map { $0.0 == k ? ($0.0, v.map { Array($0.utf8) }) : $0 }
    }
    XCTAssertEqual(DiscoveryCodec.decode(with("udp", "080")).failureReason, .INVALID_PORT)
    XCTAssertEqual(DiscoveryCodec.decode(with("udp", "65536")).failureReason, .INVALID_PORT)
    XCTAssertEqual(DiscoveryCodec.decode(with("v", "2")).failureReason, .UNSUPPORTED_VERSION)
    XCTAssertEqual(DiscoveryCodec.decode(with("pid", String(repeating: "A", count: 64))).failureReason, .INVALID_PEER_ID)
    XCTAssertEqual(DiscoveryCodec.decode(with("tag", nil)).failureReason, .BAD_VALUE)
    XCTAssertEqual(DiscoveryCodec.decode(Array(attrs.prefix(4))).failureReason, .MISSING_KEY)
    XCTAssertEqual(DiscoveryCodec.decode(attrs + [("V", Array("1".utf8))]).failureReason, .DUPLICATE_KEY)
    XCTAssertEqual(DiscoveryCodec.decode(attrs + [("x", Array("1".utf8))]).failureReason, .UNKNOWN_KEY)
    XCTAssertEqual(DiscoveryCodec.decode([("pid", [UInt8](repeating: 0x61, count: 300))]).failureReason, .TXT_TOO_LARGE)
    XCTAssertTrue(DiscoveryCodec.generateInstanceName(SeededRandom(1)).hasPrefix("wt-"))
    XCTAssertEqual(DiscoveryCodec.generateInstanceName(SeededRandom(1)).count, 9)
  }

  func testPeerTableRules() {
    let t = PeerTable(localTeamTagHex: tag, localPeerIdHex: pid(1), peerTtlMs: 1000, maxPeers: 2)
    XCTAssertEqual(t.upsertDiscovered(rec(1), ip: "10.0.0.1", nowMs: 0), .ignoredLocalPeer)
    XCTAssertEqual(t.upsertDiscovered(rec(2, tag: "ffffffffffffffff"), ip: "10.0.0.2", nowMs: 0), .ignoredForeignTeam)
    XCTAssertEqual(t.upsertDiscovered(rec(2), ip: " ", nowMs: 0), .ignoredInvalidAddress)
    guard case .added = t.upsertDiscovered(rec(2), ip: "10.0.0.2", nowMs: 0) else { return XCTFail() }
    guard case .updated(_, addressChanged: true) = t.upsertDiscovered(rec(2), ip: "10.0.0.22", nowMs: 10) else { return XCTFail() }
    guard case .added = t.upsertDiscovered(rec(3), ip: "10.0.0.3", nowMs: 20) else { return XCTFail() }
    t.markAuthenticated(pid(3))
    // Full: evicts the least recently seen unauthenticated peer (2).
    guard case .added(_, let evicted) = t.upsertDiscovered(rec(4), ip: "10.0.0.4", nowMs: 30) else { return XCTFail() }
    XCTAssertEqual(evicted, pid(2))
    t.markAuthenticated(pid(4))
    XCTAssertEqual(t.upsertDiscovered(rec(5), ip: "10.0.0.5", nowMs: 40), .rejectedTableFull)

    XCTAssertTrue(t.verifySourceAddress(shortIdHex: String(pid(3).prefix(16)), srcIp: "10.0.0.3", srcPort: 50005, nowMs: 500))
    XCTAssertFalse(t.verifySourceAddress(shortIdHex: String(pid(3).prefix(16)), srcIp: "10.9.9.9", srcPort: 50005, nowMs: 500))
    XCTAssertEqual(t.addressMismatches, 1)
    XCTAssertEqual(t.get(pid(3))?.ip, "10.0.0.3")

    XCTAssertTrue(t.markLinkOpen(pid(4), open: true, nowMs: 40))
    let expired = t.pruneExpired(nowMs: 2000)
    XCTAssertEqual(expired.map(\.peerIdHex), [pid(3)]) // 4 stays alive while its link is open
    XCTAssertEqual(t.onNetworkChanged().count, 1)
    XCTAssertEqual(t.count, 0)
  }

  func testMarksBeforeDiscoveryAreKept() {
    let t = PeerTable(localTeamTagHex: tag)
    XCTAssertFalse(t.markAuthenticated(pid(2)))
    XCTAssertFalse(t.markLinkOpen(pid(2), open: true, nowMs: 0))
    _ = t.upsertDiscovered(rec(2), ip: "10.0.0.2", nowMs: 10)
    XCTAssertEqual(t.get(pid(2))?.authenticated, true)
    XCTAssertEqual(t.get(pid(2))?.linkOpen, true)

    // Closed again before discovery, and a network change: nothing is left.
    _ = t.markLinkOpen(pid(3), open: true, nowMs: 20)
    _ = t.markLinkOpen(pid(3), open: false, nowMs: 30)
    _ = t.markLinkOpen(pid(4), open: true, nowMs: 30)
    _ = t.onNetworkChanged()
    _ = t.upsertDiscovered(rec(3), ip: "10.0.0.3", nowMs: 40)
    _ = t.upsertDiscovered(rec(4), ip: "10.0.0.4", nowMs: 40)
    XCTAssertEqual(t.snapshot().map(\.linkOpen), [false, false])
  }

  func testShortIdCollisionFlagsBoth() {
    let t = PeerTable(localTeamTagHex: tag)
    let a = DiscoveryRecord(peerIdHex: String(repeating: "a", count: 16) + String(repeating: "1", count: 48), udpPort: 1, tcpPort: 1, teamTagHex: tag)
    let b = DiscoveryRecord(peerIdHex: String(repeating: "a", count: 16) + String(repeating: "2", count: 48), udpPort: 1, tcpPort: 1, teamTagHex: tag)
    _ = t.upsertDiscovered(a, ip: "1.1.1.1", nowMs: 0)
    _ = t.upsertDiscovered(b, ip: "1.1.1.2", nowMs: 0)
    XCTAssertTrue(t.snapshot().allSatisfy(\.shortIdCollision))
    XCTAssertEqual(t.shortIdCollisionEvents, 1)
    t.remove(b.peerIdHex)
    XCTAssertFalse(t.snapshot()[0].shortIdCollision)
  }

  private func record(_ key: [UInt8], _ msg: [UInt8]) -> [UInt8] {
    try! SecureChannel(sendKey: key, recvKey: key).seal(msg).get()[0]
  }

  func testFrameAssemblerSplitsJoinsAndFailsClosed() {
    let key = [UInt8](repeating: 3, count: 32)
    let f1 = record(key, [1, 2, 3])
    let f2 = record(key, [4])
    let fa = FrameAssembler(initialPhase: .established)
    let joined = f1 + f2
    XCTAssertEqual(fa.push(Array(joined[0..<4])), .frames([]))
    XCTAssertEqual(fa.bufferedBytes, 4)
    XCTAssertEqual(fa.push(Array(joined[4..<10])), .frames([]))
    XCTAssertEqual(fa.push(Array(joined[10...])), .frames([f1, f2]))

    // RECORD is not allowed during the handshake; the header alone is enough to refuse.
    let hs = FrameAssembler()
    XCTAssertEqual(hs.push(Array(f1.prefix(6))), .fatal(.BAD_TYPE))
    XCTAssertTrue(hs.isFatal)
    XCTAssertEqual(hs.push(f1), .fatal(.BAD_TYPE))
    XCTAssertEqual(hs.bufferedBytes, 0)

    let big = FrameAssembler(initialPhase: .established)
    XCTAssertEqual(big.push([19, 1, 0, 1, 0, 0]), .fatal(.FRAME_TOO_LARGE))
    XCTAssertEqual(big.peakAllocatedBodyBytes, 0)
    XCTAssertEqual(FrameAssembler(initialPhase: .established).push([19, 2, 0, 0, 0, 17]), .fatal(.BAD_VERSION))
    XCTAssertEqual(FrameAssembler(initialPhase: .established).push([19, 1, 0, 0, 0, 3]), .fatal(.BAD_LENGTH))

    let single = FrameAssembler(initialPhase: .established)
    XCTAssertEqual(single.pushSingleFrame(joined), .ok(consumed: f1.count, frame: f1))
    XCTAssertEqual(single.pushSingleFrame(joined, offset: f1.count), .ok(consumed: f2.count, frame: f2))
  }

  func testVoiceRxStats() {
    let s = VoiceRxStatsTracker()
    s.recordFrame(roomId: 1, senderShortIdHex: "aa", sessionId: 7, seq: 0xFFFF_FFFE, nowMs: 0)
    s.recordFrame(roomId: 1, senderShortIdHex: "aa", sessionId: 7, seq: 1, nowMs: 20) // 2 lost across the wrap
    s.recordFrame(roomId: 1, senderShortIdHex: "aa", sessionId: 7, seq: 2, nowMs: 60)
    let snap = s.snapshot()[0]
    XCTAssertEqual(snap.framesReceived, 3)
    XCTAssertEqual(snap.seqGaps, 2)
    XCTAssertEqual(snap.interArrivalMeanMs, 30)
    XCTAssertEqual(snap.interArrivalP95Ms, 40)
    XCTAssertEqual(snap.interArrivalMaxMs, 40)
  }
}
