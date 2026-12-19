// Whole phones on an in-memory LAN: start, Bonjour, handshake relay, encrypted links, talking,
// Wi-Fi changes, and what happens after iOS suspended the app.
import XCTest

@testable import WtEngineCore

private let room: UInt32 = 7
private let roomKey = String(repeating: "5a", count: 32)

private func frame(_ type: UInt8, _ bodySize: Int) -> [UInt8] {
  SessionFrames.buildSessionHeader(type: type, bodyLen: bodySize) + (0..<bodySize).map { UInt8(truncatingIfNeeded: $0 &* 7) }
}
private let hs1 = frame(SessionFrameType.hs1, SessionConstants.hs1BodySize)
private let hs2 = frame(SessionFrameType.hs2, SessionConstants.hs2FixedOverhead + 180)
private let hs3 = frame(SessionFrameType.hs3, SessionConstants.hs3FixedOverhead + 180)
private let keyAB = String(repeating: "a1", count: 32)
private let keyBA = String(repeating: "b2", count: 32)

final class RuntimeTests: XCTestCase {
  var lan: FakeLan!
  var a: FakePhone!
  var b: FakePhone!

  override func setUp() {
    lan = FakeLan()
    a = FakePhone(lan, ip: "10.0.0.1", seed: 0x11)
    b = FakePhone(lan, ip: "10.0.0.2", seed: 0x80)
  }

  /// Runs a call and returns its one answer.
  func call(_ ms: Int64 = 20, _ body: (@escaping EngineRuntime.Done) -> Void) -> JsMap {
    var answers: [JsMap] = []
    body { answers.append($0) }
    lan.queue.run(ms)
    XCTAssertEqual(answers.count, 1)
    return answers.first ?? [:]
  }

  func reason(_ m: JsMap) -> String { m["ok"] as? Bool == true ? "ok" : m.str("reason") }

  func identify(_ p: FakePhone) {
    let r = call { p.runtime.setLocalIdentity(
      peerIdHex: p.peerIdHex, shortIdHex: p.shortIdHex, teamIdHex: toHex(FakePhone.team), defaultPriority: 0, $0) }
    XCTAssertEqual(reason(r), "ok")
  }

  func bringUp(_ phones: FakePhone...) {
    for p in phones {
      identify(p)
      XCTAssertEqual(reason(call { p.runtime.start($0) }), "ok")
      XCTAssertEqual(reason(call { p.runtime.setRoomKey(roomId: Int64(room), keyEpoch: 0, keyHex: roomKey, $0) }), "ok")
      XCTAssertEqual(reason(call { p.runtime.startDiscovery($0) }), "ok")
    }
    lan.queue.run(300)
  }

  func events(_ p: FakePhone, _ type: String) -> [JsMap] { p.events.filter { $0.str("type") == type } }

  /// Relays the three frames and installs keys the way link.ts does. Returns both link ids.
  func link(_ x: FakePhone, _ y: FakePhone) -> (String, String) {
    x.events = []
    y.events = []
    let r = call { x.runtime.connectLink(peerIdHex: y.peerIdHex, $0) }
    XCTAssertEqual(reason(r), "ok")
    let ix = r.str("linkId")
    let iy = events(y, "linkOpened").last?.str("linkId") ?? ""
    XCTAssertEqual(events(x, "linkOpened").last?.str("role"), "initiator")
    XCTAssertEqual(reason(call { x.runtime.sendHandshakeFrame(linkId: ix, frameHex: toHex(hs1), $0) }), "ok")
    XCTAssertEqual(reason(call { y.runtime.sendHandshakeFrame(linkId: iy, frameHex: toHex(hs2), $0) }), "ok")
    XCTAssertEqual(reason(call { x.runtime.sendHandshakeFrame(linkId: ix, frameHex: toHex(hs3), $0) }), "ok")
    XCTAssertEqual(events(y, "linkHandshakeFrame").map { $0.str("frameHex") }, [toHex(hs1), toHex(hs3)])
    XCTAssertEqual(events(x, "linkHandshakeFrame").map { $0.str("frameHex") }, [toHex(hs2)])
    XCTAssertEqual(reason(call { x.runtime.setSessionKeys(
      linkId: ix, role: "initiator", sendKeyHex: keyAB, recvKeyHex: keyBA, peerIdHex: y.peerIdHex, $0) }), "ok")
    XCTAssertEqual(reason(call { y.runtime.setSessionKeys(
      linkId: iy, role: "responder", sendKeyHex: keyBA, recvKeyHex: keyAB, peerIdHex: x.peerIdHex, $0) }), "ok")
    return (ix, iy)
  }

  // MARK: start and stop

  func testStartStopAndStatus() {
    XCTAssertEqual(a.runtime.getNetSnapshot()["running"] as? Bool, false)
    XCTAssertEqual(reason(call { self.a.runtime.start($0) }), "ok")
    XCTAssertTrue(a.locks.held)
    XCTAssertEqual(a.runtime.getStatus().str("state"), "RUNNING")
    XCTAssertEqual(a.runtime.getStatus().int("sdkInt"), 17)
    let snap = a.runtime.getNetSnapshot()
    XCTAssertEqual(snap["running"] as? Bool, true)
    XCTAssertEqual(snap.int("udpPort"), 50005)
    XCTAssertEqual(snap.int("tcpPort"), 50015)
    XCTAssertEqual(snap.str("boundAddress"), "10.0.0.1")
    XCTAssertEqual(reason(call { self.a.runtime.start($0) }), "ok", "starting twice is fine")

    _ = call { self.a.runtime.stop($0) }
    XCTAssertFalse(a.locks.held)
    XCTAssertEqual(a.udp.localPort, 0)
    XCTAssertEqual(a.tcp.localPort, 0)
    XCTAssertEqual(events(a, "state").map { $0.str("state") }, ["STARTING", "RUNNING", "STOPPING", "STOPPED"])
    XCTAssertEqual(lan.queue.pendingTimers, 0, "a stopped engine wakes nobody")
    XCTAssertEqual(reason(call { self.a.runtime.pttDown(roomId: room, priority: nil, $0) }), "ENGINE_NOT_RUNNING")
    XCTAssertEqual(reason(call { self.a.runtime.start($0) }), "ok", "and starts again")
  }

  /// Both snapshots must have the same keys, or a screen breaks only while the engine is off.
  func testStoppedAndRunningSnapshotsHaveTheSameKeys() {
    let off = a.runtime.getNetSnapshot()
    _ = call { self.a.runtime.start($0) }
    let on = a.runtime.getNetSnapshot()
    XCTAssertEqual(Set(off.keys), Set(on.keys))
    for k in ["stats", "tcpStats", "voiceTxStats", "voiceRxAccounting"] {
      XCTAssertEqual(Set(off.obj(k).keys), Set(on.obj(k).keys), k)
    }
  }

  func testStartFailures() {
    a.permissions.recordAudio = false
    XCTAssertEqual(reason(call { self.a.runtime.start($0) }), "PERMISSION_RECORD_AUDIO_DENIED")
    a.permissions.recordAudio = true

    a.udp.fails = true
    XCTAssertEqual(reason(call { self.a.runtime.start($0) }), "SERVICE_START_FAILED")
    a.udp.fails = false

    a.tcp.fails = true
    XCTAssertEqual(reason(call { self.a.runtime.start($0) }), "SERVICE_START_FAILED")
    XCTAssertEqual(a.udp.localPort, 0, "the voice socket is closed again")
    a.tcp.fails = false

    a.tcp.neverAnswers = true
    XCTAssertEqual(reason(call(6_000) { self.a.runtime.start($0) }), "SERVICE_START_FAILED")
    a.tcp.neverAnswers = false

    a.locks.fail = true
    XCTAssertEqual(reason(call { self.a.runtime.start($0) }), "SERVICE_START_FAILED")
    a.locks.fail = false

    XCTAssertEqual(a.runtime.getStatus().str("state"), "STOPPED")
    XCTAssertEqual(reason(call { self.a.runtime.start($0) }), "ok")
  }

  func testStopWhileStartingAnswersEveryCaller() {
    var answers: [String] = []
    a.runtime.start { answers.append("s1 " + self.reason($0)) }
    a.runtime.start { answers.append("s2 " + self.reason($0)) }
    a.runtime.stop { answers.append("stop " + self.reason($0)) }
    lan.queue.run(10_000)
    XCTAssertEqual(answers, ["s1 SERVICE_START_FAILED", "s2 SERVICE_START_FAILED", "stop ok"])
    XCTAssertEqual(a.runtime.getStatus().str("state"), "STOPPED")
    XCTAssertEqual(a.tcp.localPort, 0)
  }

  func testBadArgumentsAreRefused() {
    _ = call { self.a.runtime.start($0) }
    let rt = a.runtime!
    let id = a.peerIdHex
    XCTAssertEqual(reason(call { rt.setLocalIdentity(peerIdHex: "zz", shortIdHex: "", teamIdHex: "", defaultPriority: 0, $0) }), "INVALID_PEER_ID")
    XCTAssertEqual(reason(call { rt.setLocalIdentity(peerIdHex: id, shortIdHex: a.shortIdHex, teamIdHex: id, defaultPriority: 4, $0) }), "INVALID_PRIORITY")
    XCTAssertEqual(reason(call { rt.setRoomKey(roomId: -1, keyEpoch: 0, keyHex: roomKey, $0) }), "INVALID_ROOM_ID")
    XCTAssertEqual(reason(call { rt.setRoomKey(roomId: 1, keyEpoch: 256, keyHex: roomKey, $0) }), "INVALID_KEY_EPOCH")
    XCTAssertEqual(reason(call { rt.setRoomKey(roomId: 1, keyEpoch: 0, keyHex: "00", $0) }), "INVALID_KEY_HEX")
    XCTAssertEqual(reason(call { rt.startDiscovery($0) }), "IDENTITY_NOT_SET")
    XCTAssertEqual(reason(call { rt.pttDown(roomId: 1, priority: nil, $0) }), "IDENTITY_NOT_SET")
    identify(a)
    XCTAssertEqual(reason(call { rt.pttDown(roomId: 1, priority: nil, $0) }), "NO_ROOM_KEY")
    XCTAssertEqual(reason(call { rt.pttDown(roomId: 1, priority: 300, $0) }), "INVALID_PRIORITY")
    XCTAssertEqual(reason(call { rt.connectLink(peerIdHex: b.peerIdHex, $0) }), "PEER_NOT_FOUND")
    XCTAssertEqual(reason(call { rt.connectLink(peerIdHex: "xyz", $0) }), "INVALID_PEER_ID")
    XCTAssertEqual(reason(call { rt.sendMessage(linkId: "tcp-9", messageHex: "0", $0) }), "INVALID_HEX")
    XCTAssertEqual(reason(call { rt.sendMessage(linkId: "tcp-9", messageHex: "00", $0) }), "LINK_NOT_FOUND")
    XCTAssertEqual(reason(call { rt.setSessionKeys(linkId: "tcp-9", role: "boss", sendKeyHex: keyAB, recvKeyHex: keyBA, peerIdHex: nil, $0) }), "INVALID_ROLE")
  }

  // MARK: discovery

  func testTwoPhonesFindEachOtherAndLoseEachOther() {
    bringUp(a, b)
    let peers = a.runtime.getNetSnapshot().arr("peers")
    XCTAssertEqual(peers.map { $0.str("peerIdHex") }, [b.peerIdHex], "and not itself")
    XCTAssertEqual(peers[0].str("ip"), "10.0.0.2")
    XCTAssertEqual(peers[0]["nsdPresent"] as? Bool, true)
    XCTAssertEqual(events(a, "peers").last?.arr("peers").count, 1)

    XCTAssertEqual(reason(call { self.b.runtime.stop($0) }), "ok")
    lan.queue.run(300)
    XCTAssertEqual(a.runtime.getNetSnapshot().arr("peers").first?["nsdPresent"] as? Bool, false)
  }

  func testJunkFromBonjourIsIgnored() {
    bringUp(a)
    for txt: [UInt8] in [[], [255, 1], [0], [1, 61], Array("\u{9}pid=12345".utf8), [UInt8](repeating: 1, count: 4_000)] {
      a.bonjour.inject(.found(name: "wt-bad", ip: "10.0.0.9", txt: txt))
    }
    a.bonjour.inject(.lost(name: "never seen"))
    XCTAssertEqual(a.runtime.getNetSnapshot().arr("peers").count, 0)
    a.bonjour.inject(.error(code: "LOCAL_NETWORK_DENIED", message: "x"))
    XCTAssertEqual(events(a, "error").last?.str("code"), "LOCAL_NETWORK_DENIED")
  }

  // MARK: links

  func testHandshakeRelayAndMessagesBothWays() {
    bringUp(a, b)
    let (ia, ib) = link(a, b)
    XCTAssertEqual(events(a, "linkEstablished").last?.str("peerIdHex"), b.peerIdHex)
    XCTAssertEqual(a.runtime.getNetSnapshot().arr("peers").first?["linkOpen"] as? Bool, true)
    XCTAssertEqual(a.tcp.lastDial?.lanOnly, true)

    var toB: [String] = []
    for n in [0, 1, 4_096, 16_383, 16_384, 65_535] {
      let m = [UInt8](repeating: UInt8(truncatingIfNeeded: n + 1), count: n)
      toB.append(toHex(m))
      XCTAssertEqual(reason(call { self.a.runtime.sendMessage(linkId: ia, messageHex: toHex(m), $0) }), "ok")
      XCTAssertEqual(reason(call { self.b.runtime.sendMessage(linkId: ib, messageHex: toHex(m.reversed()), $0) }), "ok")
    }
    XCTAssertEqual(events(b, "linkMessage").map { $0.str("messageHex") }, toB)
    XCTAssertEqual(events(a, "linkMessage").count, toB.count)
    XCTAssertEqual(
      reason(call { self.a.runtime.sendMessage(linkId: ia, messageHex: String(repeating: "00", count: 65_536), $0) }),
      "MESSAGE_TOO_LARGE")
    XCTAssertEqual(
      reason(call { self.a.runtime.setSessionKeys(linkId: ia, role: "initiator", sendKeyHex: keyAB, recvKeyHex: keyBA, peerIdHex: nil, $0) }),
      "INVALID_PHASE", "keys are installed once")

    // No key byte in any event or snapshot.
    let all = String(describing: a.events) + String(describing: b.events) + String(describing: a.runtime.getNetSnapshot())
    for secret in [keyAB, keyBA, roomKey] { XCTAssertFalse(all.contains(secret.prefix(16))) }

    _ = call { self.a.runtime.closeLink(linkId: ia, reason: "BYE", $0) }
    XCTAssertEqual(events(a, "linkClosed").last?.str("reason"), "BYE")
    XCTAssertEqual(events(b, "linkClosed").last?.str("reason"), "EOF")
  }

  /// After its Wi-Fi blinked, b dials again while a still holds the old link.
  func testReplacedLinkKeepsTheBonjourPeer() {
    bringUp(a, b)
    let (ib, _) = link(b, a)
    lan.unreachable = true
    _ = call { self.b.runtime.closeLink(linkId: ib, reason: nil, $0) }
    lan.unreachable = false
    _ = link(b, a)
    XCTAssertEqual(events(a, "linkClosed").map { $0.str("reason") }, ["REPLACED_BY_NEWER_LINK"])
    let peer = a.runtime.getNetSnapshot().arr("peers").first
    XCTAssertEqual(peer?["linkOpen"] as? Bool, true)
    XCTAssertEqual(peer?["nsdPresent"] as? Bool, true)
  }

  // MARK: talking

  func testStopWhileTalkingLeavesNothingRunning() {
    bringUp(a, b)
    _ = call { self.a.runtime.pttDown(roomId: room, priority: nil, $0) }
    _ = call { self.a.runtime.devStartSyntheticVoice(roomId: room, $0) }
    _ = call { self.a.runtime.stop($0) }
    _ = call { self.b.runtime.stop($0) }
    lan.queue.run(300)
    XCTAssertNil(a.audio.capturing)
    XCTAssertEqual(lan.queue.pendingTimers, 0)
  }

  func testPressIsHeardOnTheOtherPhone() {
    bringUp(a, b)
    a.events = []
    XCTAssertEqual(reason(call { self.a.runtime.pttDown(roomId: room, priority: nil, $0) }), "ok")
    XCTAssertEqual(a.audio.capturing, room)
    XCTAssertEqual(b.audio.playing, [room])
    let f = events(b, "floor").last!
    XCTAssertEqual(f.str("status"), "RECEIVING")
    XCTAssertEqual(f.str("holderShortIdHex"), a.shortIdHex)

    for i in 0..<50 {
      a.runtime.sendCapturedVoice(roomId: room, packet: [UInt8(i), 1, 2])
      lan.queue.run(20)
    }
    XCTAssertEqual(b.audio.heard.map { $0[0] }, (0..<50).map { UInt8($0) })
    XCTAssertGreaterThan(a.runtime.getNetSnapshot().int("schedulerWakeups"), 0)

    XCTAssertEqual(reason(call { self.b.runtime.pttDown(roomId: room, priority: nil, $0) }), "ok")
    XCTAssertTrue(events(b, "floor").contains { $0.str("event") == "busy" })
    XCTAssertEqual(reason(call { self.a.runtime.pttUp(roomId: room, $0) }), "ok")
    XCTAssertNil(a.audio.capturing)
    XCTAssertEqual(b.audio.playing, [])
    XCTAssertTrue(events(a, "floor").last!.isNull("holderShortIdHex"))
    b.runtime.onRxPlayedOut(roomId: room)
    XCTAssertEqual(b.audio.cues.last, .RX_OVER)

    a.runtime.sendCapturedVoice(roomId: room, packet: [99])
    lan.queue.run(5_000)
    XCTAssertEqual(b.audio.heard.count, 50, "nothing after the release")
    XCTAssertEqual(lan.queue.pendingTimers, 0, "an idle engine has no timers")
  }

  /// Deleting the app leaves the team keys in the keychain: the new install is the same member.
  func testAReinstalledPhoneIsStillHeard() {
    bringUp(a, b)
    for _ in 0..<3 {
      _ = call { self.a.runtime.pttDown(roomId: room, priority: nil, $0) }
      _ = call { self.a.runtime.pttUp(roomId: room, $0) }
    }
    _ = call { self.a.runtime.stop($0) }
    lan.phones.removeAll { $0 === a }
    let again = FakePhone(lan, ip: "10.0.0.1", seed: 0x11, counters: a.counters, install: 1)
    bringUp(again)
    XCTAssertEqual(reason(call { again.runtime.pttDown(roomId: room, priority: nil, $0) }), "ok")
    again.runtime.sendCapturedVoice(roomId: room, packet: [77])
    lan.queue.run(20)
    XCTAssertEqual(b.audio.heard, [[77]])
    XCTAssertTrue(a.settings.stored.isEmpty, "nothing that matters is in the part iOS deletes")
  }

  func testListenRoomIsRememberedAndFiltersPlayback() {
    bringUp(a, b)
    XCTAssertEqual(reason(call { self.b.runtime.setRoomKey(roomId: 8, keyEpoch: 0, keyHex: roomKey, $0) }), "ok")
    _ = call { self.b.runtime.setListenRoom(8, $0) }
    _ = call { self.a.runtime.pttDown(roomId: room, priority: nil, $0) }
    a.runtime.sendCapturedVoice(roomId: room, packet: [1])
    lan.queue.run(20)
    XCTAssertEqual(b.audio.playing, [])
    XCTAssertEqual(b.audio.heard, [])
    _ = call { self.b.runtime.setListenRoom(room, $0) }
    XCTAssertEqual(b.audio.playing, [room], "joins a talk that is already on")
    XCTAssertEqual(b.runtime.getListenRoom(), room)
    XCTAssertEqual(b.settings.stored[EngineRuntime.listenRoomKey], Int64(room))
    _ = call { self.b.runtime.setListenRoom(nil, $0) }
    XCTAssertNil(b.settings.stored[EngineRuntime.listenRoomKey])
  }

  func testDeveloperBurstsRunWithoutJs() {
    bringUp(a, b)
    XCTAssertEqual(reason(call { self.a.runtime.devPttDown(roomId: room, priority: nil, delayMs: 1_000, holdMs: 2_000, $0) }), "ok")
    XCTAssertNil(a.audio.capturing)
    lan.queue.run(1_100)
    XCTAssertEqual(a.audio.capturing, room)
    XCTAssertEqual(reason(call(1_000) { self.a.runtime.devStartSyntheticVoice(roomId: room, $0) }), "ok")
    XCTAssertEqual(Double(b.audio.heard.count), 50, accuracy: 2)
    XCTAssertEqual(b.audio.heard.first?.count, 60)
    lan.queue.run(3_000)
    XCTAssertEqual(a.runtime.getNetSnapshot().arr("floors").first?.str("status"), "IDLE")
    XCTAssertEqual(lan.queue.pendingTimers, 0)
  }

  func testFloorSequenceSurvivesARestart() {
    bringUp(a, b)
    for _ in 0..<3 {
      _ = call { self.a.runtime.pttDown(roomId: room, priority: nil, $0) }
      _ = call { self.a.runtime.pttUp(roomId: room, $0) }
    }
    _ = call { self.a.runtime.stop($0) }
    bringUp(a)
    _ = call { self.a.runtime.pttDown(roomId: room, priority: nil, $0) }
    XCTAssertEqual(b.audio.playing, [room], "the teammate does not take the new talk for an old one")
  }

  func testHostileDatagramsNeverTrap() {
    bringUp(a, b)
    let rng = Prng(99)
    for _ in 0..<3_000 { a.udp.inject("10.0.0.\(rng.int(255))", rng.int(65_536), rng.bytes(rng.int(1_300))) }
    _ = call { self.b.runtime.pttDown(roomId: room, priority: nil, $0) }
    XCTAssertEqual(a.audio.playing, [room])
  }

  // MARK: Wi-Fi changes and suspension

  func testWifiLossAndReturn() {
    bringUp(a, b)
    _ = link(a, b)
    a.events = []
    a.move(to: nil)
    lan.queue.run()
    XCTAssertEqual(events(a, "networkChanged").last?["available"] as? Bool, false)
    XCTAssertEqual(events(a, "linkClosed").last?.str("reason"), "NETWORK_CHANGED")
    XCTAssertEqual(a.runtime.getNetSnapshot().arr("peers").count, 0)
    XCTAssertFalse(a.bonjour.isActive)

    a.move(to: "10.0.0.77")
    lan.queue.run(500)
    XCTAssertEqual(events(a, "networkChanged").last?.str("boundAddress"), "10.0.0.77")
    XCTAssertEqual(a.runtime.getNetSnapshot().arr("peers").count, 1, "Bonjour restarted by itself")
    XCTAssertEqual(b.runtime.getNetSnapshot().arr("peers").first?.str("ip"), "10.0.0.77")
    _ = call { self.b.runtime.pttDown(roomId: room, priority: nil, $0) }
    XCTAssertEqual(a.audio.playing, [room])
  }

  func testSameAddressKeepsLinks() {
    bringUp(a, b)
    let (ia, _) = link(a, b)
    a.watch.changed()
    a.runtime.onAppForeground()
    lan.queue.run()
    XCTAssertEqual(events(a, "linkClosed").count, 0)
    XCTAssertEqual(reason(call { self.a.runtime.sendMessage(linkId: ia, messageHex: "01", $0) }), "ok")
  }

  func testDeadSocketsAreReopenedInTheForeground() {
    bringUp(a, b)
    _ = link(a, b)
    a.loseSockets()
    _ = call { self.b.runtime.pttDown(roomId: room, priority: nil, $0) }
    XCTAssertEqual(a.audio.playing, [], "deaf while the socket is gone")
    _ = call { self.b.runtime.pttUp(roomId: room, $0) }

    a.runtime.onAppForeground()
    lan.queue.run(500)
    XCTAssertTrue(a.udp.isAlive && a.tcp.isAlive && a.bonjour.isActive)
    _ = call { self.b.runtime.pttDown(roomId: room, priority: nil, $0) }
    XCTAssertEqual(a.audio.playing, [room])
    _ = link(b, a)
  }

  func testDeadSocketsAreReopenedWhenTheSystemReportsThemLate() {
    bringUp(a, b)
    a.runtime.onAppForeground() // looks healthy
    lan.queue.run()
    a.events = []
    a.loseSockets(told: true)
    lan.queue.run(1_500)
    XCTAssertTrue(a.udp.isAlive && a.tcp.isAlive)
    XCTAssertEqual(events(a, "networkChanged").count, 1, "once, not once per socket")
    _ = call { self.b.runtime.pttDown(roomId: room, priority: nil, $0) }
    XCTAssertEqual(a.audio.playing, [room])

    a.loseSockets(told: true)
    lan.queue.run(1_500)
    XCTAssertTrue(a.udp.isAlive && a.tcp.isAlive, "and every time it happens")

    a.loseSockets(told: true)
    _ = call { self.a.runtime.stop($0) }
    lan.queue.run(3_000)
    XCTAssertEqual(a.udp.localPort, 0, "a stopped engine stays stopped")
  }

  func testFailedReopenIsReportedAndTriedAgain() {
    bringUp(a, b)
    a.loseSockets()
    a.tcp.fails = true
    a.udp.fails = true
    a.runtime.onAppForeground()
    lan.queue.run()
    XCTAssertEqual(events(a, "error").map { $0.str("code") }, ["UDP_BIND_FAILED", "TCP_LISTEN_FAILED"])
    a.tcp.fails = false
    a.udp.fails = false
    a.runtime.onAppForeground()
    lan.queue.run(500)
    XCTAssertTrue(a.udp.isAlive && a.tcp.isAlive && a.bonjour.isActive)
  }

  // MARK: hubs at other sites

  func testHubLinkCarriesVoiceAndIsDialledOutsideTheLan() {
    let c = FakePhone(lan, ip: "10.0.0.3", seed: 0x40)
    bringUp(a, b)
    identify(c)
    _ = call { c.runtime.start($0) }
    _ = call { c.runtime.setRoomKey(roomId: Int64(room), keyEpoch: 0, keyHex: roomKey, $0) }
    // c is at another site: no Bonjour, only a configured address.
    let set = call { self.a.runtime.setStaticPeers(
      [(c.peerIdHex.uppercased(), " 10.0.0.3 ", 50015), ("bad", "h", 1), (self.b.peerIdHex, "h", 70_000)], $0) }
    XCTAssertEqual(set.int("count"), 1)
    let (ia, ic) = link(a, c)
    XCTAssertEqual(a.tcp.lastDial?.lanOnly, false)
    _ = call { self.a.runtime.setHubLinks([ia], $0) }
    _ = call { c.runtime.setHubLinks([ic], $0) }

    _ = call { self.b.runtime.pttDown(roomId: room, priority: nil, $0) }
    b.runtime.sendCapturedVoice(roomId: room, packet: [42])
    lan.queue.run()
    XCTAssertEqual(c.audio.heard, [[42]], "b's voice reaches c through a")
    XCTAssertEqual(events(c, "linkMessage").count, 0, "tunnelled voice never reaches JS")
    var stats: [JsMap] = []
    a.runtime.hubRelayStats { stats = $0 }
    lan.queue.run()
    XCTAssertGreaterThan(stats.first?.int("udpOut") ?? 0, 0)
  }
}
