import XCTest

@testable import WtEngineCore

final class TestClock: EngineClock {
  var now: Int64
  init(_ now: Int64) { self.now = now }
  func nowMs() -> Int64 { now }
}

/// SplitMix64 bytes, deterministic.
final class SeededRandom: EngineRandom {
  private var state: UInt64
  init(_ seed: UInt64) { state = seed }
  func bytes(_ n: Int) -> [UInt8] {
    (0..<n).map { _ in
      state &+= 0x9E37_79B9_7F4A_7C15
      var z = state
      z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
      z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
      return UInt8(truncatingIfNeeded: z ^ (z >> 31))
    }
  }
}

final class RecordingSink: EngineSink {
  var events: [EngineSinkEvent] = []
  func onEvent(_ event: EngineSinkEvent) { events.append(event) }
}

final class RecordingUdp: UdpOut {
  var sent: [(String, Int, [UInt8])] = []
  var fail = false
  func send(ip: String, port: Int, bytes: [UInt8]) -> UdpSendResult {
    if fail { return .err("down") }
    sent.append((ip, port, bytes))
    return .ok
  }
}

final class MemoryFloorSeqStore: FloorSeqStore {
  var saved: [String: UInt16] = [:]
  func load(shortIdHex: String, roomId: UInt32) -> UInt16? { saved["\(shortIdHex):\(roomId)"] }
  func save(shortIdHex: String, roomId: UInt32, floorSeq: UInt16) { saved["\(shortIdHex):\(roomId)"] = floorSeq }
}

final class EngineCoreTests: XCTestCase {
  private func rep(_ b: UInt8, _ n: Int = 32) -> [UInt8] { [UInt8](repeating: b, count: n) }

  private func secure(_ p: ProtocolPacket, _ key: [UInt8]) -> [UInt8] {
    try! PacketCrypto.sealPacket(p, roomKey: key)
  }

  func testVoiceOnlyFromHolderAndAddressMismatchCounted() {
    let clock = TestClock(1000)
    let sink = RecordingSink()
    let team = rep(0x11)
    let key = rep(0x22)
    let local = rep(0x01)
    let a = rep(0x0A)
    let b = rep(0x0B)
    let core = EngineCore(udpOut: RecordingUdp(), clock: clock, random: SeededRandom(1), sink: sink)
    core.setLocalIdentity(peerId: local, shortId: Array(local.prefix(8)), teamId: team)
    core.setRoomKey(roomId: 1, keyEpoch: 0, key: key)
    core.onPeerDiscovered(DiscoveryCodec.build(peerId: a, teamId: team, udpPort: 50005, tcpPort: 50015), ip: "10.0.0.10")
    core.onPeerDiscovered(DiscoveryCodec.build(peerId: b, teamId: team, udpPort: 50005, tcpPort: 50015), ip: "10.0.0.11")

    let hA = CommonHeader(flags: PacketFlags.secure, senderShortId: Array(a.prefix(8)), roomId: 1, keyEpoch: 0, sessionId: 100)
    let hB = CommonHeader(flags: PacketFlags.secure, senderShortId: Array(b.prefix(8)), roomId: 1, keyEpoch: 0, sessionId: 200)
    core.onDatagram(srcIp: "10.0.0.10", srcPort: 50005, bytes: secure(.floor(FloorPacket(header: hA, action: 1, priority: 0, floorSeq: 1, seq: 1)), key))
    XCTAssertEqual(core.getRoomFloorState(1)?.status, .RECEIVING)
    XCTAssertEqual(core.getStatsSnapshot().addressMismatches, 0)

    core.onDatagram(srcIp: "10.0.0.11", srcPort: 50005, bytes: secure(.voice(VoicePacket(header: hB, seq: 1, timestamp: 0, codec: 1, payload: [9, 9, 9])), key), nowMs: 1020)
    XCTAssertFalse(sink.events.contains { if case .voicePayload = $0 { return true } else { return false } })
    XCTAssertEqual(core.getStatsSnapshot().rxDropped[EngineCore.dropVoiceNotHolder], 1)
    XCTAssertEqual(core.getVoiceRxAccountingSnapshot().dropsByReason[EngineCore.voiceDropNotHolderYet], 1)

    core.onDatagram(srcIp: "10.0.0.250", srcPort: 50005, bytes: secure(.voice(VoicePacket(header: hA, seq: 1, timestamp: 320, codec: 1, payload: [1, 2, 3, 4])), key), nowMs: 1040)
    let payloads = sink.events.compactMap { e -> [UInt8]? in
      if case .voicePayload(_, _, _, _, let bytes) = e { return bytes }
      return nil
    }
    XCTAssertEqual(payloads, [[1, 2, 3, 4]])
    XCTAssertEqual(core.getStatsSnapshot().addressMismatches, 1)
    XCTAssertEqual(core.getPeer(ProtocolHelpers.bytesToHex(a))?.ip, "10.0.0.10")
  }

  func testPlaintextRejectedTickDelayAndSend() {
    let clock = TestClock(5000)
    let udp = RecordingUdp()
    let team = rep(0x33)
    let key = rep(0x44)
    let local = rep(0x05)
    let remote = rep(0x07)
    let core = EngineCore(udpOut: udp, clock: clock, random: SeededRandom(2), sink: RecordingSink())
    core.setLocalIdentity(peerId: local, shortId: Array(local.prefix(8)), teamId: team)
    core.setRoomKey(roomId: 7, keyEpoch: 0, key: key)
    core.onPeerDiscovered(DiscoveryCodec.build(peerId: remote, teamId: team, udpPort: 50005, tcpPort: 50015), ip: "10.0.0.7")
    XCTAssertNil(core.nextTickDelayMs())

    let plain = try! ProtocolCodec.encodeFloor(
      FloorPacket(header: CommonHeader(flags: 0, senderShortId: rep(6, 8), roomId: 7, keyEpoch: 0, sessionId: 1), action: 1, priority: 0, floorSeq: 1, seq: 1))
    core.onDatagram(srcIp: "10.0.0.2", srcPort: 50005, bytes: plain)
    XCTAssertEqual(core.getStatsSnapshot().rxDropped["PLAINTEXT_REJECTED"], 1)
    XCTAssertEqual(core.getRoomFloorState(7)?.status, .IDLE)

    core.pttDown(roomId: 7)
    XCTAssertEqual(udp.sent.count, 3) // START sealed once, sent 3 times
    XCTAssertEqual(Set(udp.sent.map { toHex($0.2) }).count, 1)
    let d = core.nextTickDelayMs()
    XCTAssertNotNil(d)
    XCTAssertTrue((0...50).contains(d!))
    XCTAssertFalse(core.sendVoiceFrame(roomId: 7, opusBytes: rep(0, 1153)))
    XCTAssertTrue(core.sendVoiceFrame(roomId: 7, opusBytes: rep(0, 60)))
    XCTAssertEqual(core.getStatsSnapshot().txVoicePackets, 1)

    // The remote side can open what we sent.
    let rx = RoomKeyring()
    rx.setKey(roomId: 7, keyEpoch: 0, key: key)
    guard case .success(let opened) = PacketCrypto.openPacket(udp.sent.last!.2, keyring: rx), case .voice(let v) = opened.packet else {
      return XCTFail("remote could not open the voice frame")
    }
    XCTAssertEqual(v.payload, rep(0, 60))
    XCTAssertEqual(v.timestamp, 0)

    core.pttUp(roomId: 7, nowMs: 5100)
    XCTAssertEqual(core.getRoomFloorState(7)?.status, .IDLE)
    XCTAssertNil(core.nextTickDelayMs(nowMs: 5100))
  }

  func testSendErrorsCountedAndWatchdogReleases() {
    let udp = RecordingUdp()
    udp.fail = true
    let team = rep(0x55)
    let key = rep(0x66)
    let local = rep(0x01)
    let remote = rep(0x02)
    let core = EngineCore(udpOut: udp, clock: TestClock(1000), random: SeededRandom(3), sink: RecordingSink())
    core.setLocalIdentity(peerId: local, shortId: Array(local.prefix(8)), teamId: team)
    core.setRoomKey(roomId: 1, keyEpoch: 0, key: key)
    core.onPeerDiscovered(DiscoveryCodec.build(peerId: remote, teamId: team, udpPort: 50005, tcpPort: 50015), ip: "10.0.0.2")
    core.pttDown(roomId: 1)
    XCTAssertGreaterThan(core.getStatsSnapshot().txSendErrors, 0)

    let h = CommonHeader(flags: PacketFlags.secure, senderShortId: Array(remote.prefix(8)), roomId: 1, keyEpoch: 0, sessionId: 1)
    core.onDatagram(srcIp: "10.0.0.2", srcPort: 50005, bytes: secure(.floor(FloorPacket(header: h, action: 1, priority: FloorPriority.emergency, floorSeq: 1, seq: 1)), key), nowMs: 1050)
    XCTAssertEqual(core.getRoomFloorState(1)?.status, .RECEIVING)
    core.onTick(nowMs: 3000)
    XCTAssertEqual(core.getRoomFloorState(1)?.status, .IDLE)
  }

  func testSessionRotatesBeforeSeqLimitAndFloorSeqIsRemembered() {
    let udp = RecordingUdp()
    let store = MemoryFloorSeqStore()
    let team = rep(0x77)
    let key = rep(0x88)
    let local = rep(0x03)
    let core = EngineCore(udpOut: udp, clock: TestClock(0), random: SeededRandom(4), sink: RecordingSink(), floorSeqStore: store)
    core.setLocalIdentity(peerId: local, shortId: Array(local.prefix(8)), teamId: team)
    core.setRoomKey(roomId: 2, keyEpoch: 5, key: key)
    let before = core.currentSessionId
    core.setNextTxSeqForTest(roomId: 2, packetType: PacketType.floor, nextSeq: 0xFFFF_FFF0)
    core.pttDown(roomId: 2, nowMs: 0)
    XCTAssertNotEqual(core.currentSessionId, before)
    XCTAssertEqual(core.getStatsSnapshot().sessionRotations, 1)
    XCTAssertEqual(store.saved["\(toHex(Array(local.prefix(8)))):2"], 1)

    // A fresh core for the same identity starts 16 past the saved floorSeq (ADR-037).
    let core2 = EngineCore(udpOut: udp, clock: TestClock(0), random: SeededRandom(5), sink: RecordingSink(), floorSeqStore: store)
    core2.setLocalIdentity(peerId: local, shortId: Array(local.prefix(8)), teamId: team)
    core2.setRoomKey(roomId: 2, keyEpoch: 5, key: key)
    XCTAssertEqual(core2.getRoomFloorState(2)?.localFloorSeq, 17)
  }

  func testTunnelledOwnPacketDroppedAndTapSeesTraffic() {
    let team = rep(0x12)
    let key = rep(0x34)
    let local = rep(0x09)
    let core = EngineCore(udpOut: RecordingUdp(), clock: TestClock(0), random: SeededRandom(6), sink: RecordingSink())
    core.setLocalIdentity(peerId: local, shortId: Array(local.prefix(8)), teamId: team)
    core.setRoomKey(roomId: 1, keyEpoch: 0, key: key)
    var tapped: [(UInt8, String?)] = []
    core.packetTap = { _, type, source in tapped.append((type, source)) }
    core.pttDown(roomId: 1, nowMs: 0)
    XCTAssertEqual(tapped.count, 1)
    XCTAssertNil(tapped[0].1)

    let own = secure(
      .floor(FloorPacket(header: CommonHeader(flags: 1, senderShortId: Array(local.prefix(8)), roomId: 1, keyEpoch: 0, sessionId: 9), action: 1, priority: 0, floorSeq: 3, seq: 1)), key)
    core.onDatagram(srcIp: "hub", srcPort: 0, bytes: own, nowMs: 10, source: "link-1")
    XCTAssertEqual(core.getStatsSnapshot().rxDropped[EngineCore.dropOwnPacket], 1)
  }
}
