import Foundation
import XCTest

@testable import WtEngineCore

final class FeatureLogicTests: XCTestCase {
  private var tmp: URL!

  override func setUp() {
    tmp = FileManager.default.temporaryDirectory.appendingPathComponent("wt-\(UUID().uuidString)")
    try? FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
  }

  override func tearDown() { try? FileManager.default.removeItem(at: tmp) }

  // MARK: state machine

  final class Locks: LockSet {
    var held = 0
    var fail = false
    func acquire() throws {
      if fail { throw NSError(domain: "t", code: 1) }
      held += 1
    }
    func release() throws { held -= 1 }
  }

  func testStateMachineLifecycleAndLockFailure() {
    let locks = Locks()
    var t: Int64 = 0
    let sm = EngineStateMachine(lockSet: locks, clockMs: { t })
    var events: [EngineEvent] = []
    sm.addListener { events.append($0) }
    XCTAssertEqual(sm.beginStart(), .ENTERED_STARTING)
    XCTAssertEqual(sm.beginStart(), .ALREADY_STARTING)
    t = 5
    XCTAssertTrue(sm.onStarted())
    XCTAssertEqual(locks.held, 1)
    XCTAssertEqual(sm.snapshot(), .init(state: .RUNNING, sinceMs: 5))
    XCTAssertTrue(sm.failRunning(.SERVICE_START_FAILED, message: "x"))
    XCTAssertEqual(locks.held, 0)
    XCTAssertEqual(
      events.map { e -> String in
        switch e {
        case .stateChanged(let s, _, _): return s.rawValue
        case .errorOccurred(let c, _, _): return "E:" + c
        }
      }, ["STARTING", "RUNNING", "E:SERVICE_START_FAILED", "STOPPING", "STOPPED"])

    locks.fail = true
    XCTAssertEqual(sm.beginStart(), .ENTERED_STARTING)
    XCTAssertFalse(sm.onStarted())
    XCTAssertEqual(sm.snapshot().state, .STOPPED)
    XCTAssertEqual(sm.beginStop(), .ALREADY_STOPPED)
  }

  // MARK: scheduler, hub relay

  func testSchedulerSkipsLateFramesWithoutBurst() {
    let s = AbsoluteVoiceScheduler(startMs: 1000)
    XCTAssertEqual(s.onTick(nowMs: 1000).nextDelayMs, 20)
    XCTAssertEqual(s.onTick(nowMs: 1030).skippedLate, 0) // 10 ms late is fine
    let late = s.onTick(nowMs: 1150) // frame 2 due at 1040, 110 ms late
    XCTAssertEqual(late.skippedLate, 5)
    XCTAssertEqual(late.frameIndex, 7)
    XCTAssertEqual(s.totalSkippedLate, 5)
  }

  func testHubRelayTunnelsAndRelays() {
    var sent: [(String, [UInt8])] = []
    var lan: [([UInt8], Int)] = []
    var ingested: [([UInt8], String)] = []
    let r = HubRelay(
      sendToLink: { sent.append(($0, $1)); return true }, relayToLan: { lan.append(($0, $1)) },
      ingest: { ingested.append(($0, $1)) })
    r.setHubLinks(["a", "b", "a"])
    XCTAssertFalse(r.onLinkMessage("a", [0x10, 0x02, 9]))
    XCTAssertFalse(r.onLinkMessage("zz", [0x10, 0x01, 9]))
    XCTAssertTrue(r.onLinkMessage("a", [0x10, 0x01, 9, 8]))
    XCTAssertEqual(ingested.first?.0, [9, 8])
    r.onPacket([7], PacketType.floor, "a")
    XCTAssertEqual(lan.first?.1, 3)
    XCTAssertEqual(sent.map(\.0), ["b"]) // never back to its source
    XCTAssertEqual(sent.first?.1, [0x10, 0x01, 7])
    r.onPacket([6], PacketType.voice, nil)
    XCTAssertEqual(sent.count, 3)
    XCTAssertEqual(r.stats().map(\.udpOut), [1, 2])
  }

  // MARK: man down

  func testManDownAndFall() {
    let m = ManDownLogic(stillMs: 1000)
    var t: Int64 = 0
    XCTAssertNil(m.onSample(nowMs: t, x: 0, y: 0, z: 9.81))
    t = 999
    XCTAssertNil(m.onSample(nowMs: t, x: 0, y: 0, z: 9.81))
    XCTAssertEqual(m.onSample(nowMs: 1000, x: 0, y: 0, z: 9.81), ManDownLogic.reasonManDown)
    XCTAssertNil(m.onSample(nowMs: 5000, x: 0, y: 0, z: 9.81)) // fires once

    let f = ManDownLogic()
    var now: Int64 = 0
    f.reset(nowMs: now)
    for _ in 0..<5 {
      now += 20
      _ = f.onSample(nowMs: now, x: 0, y: 0, z: 0.5)
    } // 80 ms free fall
    now += 20
    _ = f.onSample(nowMs: now, x: 0, y: 30, z: 0) // impact
    var reason: String?
    while reason == nil && now < 20_000 {
      now += 100
      reason = f.onSample(nowMs: now, x: 0, y: 0, z: 9.81)
    }
    XCTAssertEqual(reason, ManDownLogic.reasonFall)
    XCTAssertLessThan(now, 6_000)
  }

  // MARK: console

  func testLoginGuard() {
    var t: Int64 = 0
    let g = LoginGuard(now: { t })
    for _ in 0..<5 { _ = g.fail("10.0.0.5") }
    guard case .blocked("address", 60_000) = g.check("10.0.0.5") else { return XCTFail() }
    XCTAssertEqual(g.check("10.0.0.6"), .ok)
    for i in 0..<4 { _ = g.fail("10.0.1.\(i)") }
    XCTAssertEqual(g.fail("10.0.2.1").lockedForMs, 60_000) // 10th wrong PIN
    guard case .blocked("hub", _) = g.check("10.0.0.9") else { return XCTFail() }
    XCTAssertEqual(g.check("127.0.0.1"), .ok)
    t = 61_000
    XCTAssertEqual(g.check("10.0.0.5"), .ok)
    XCTAssertTrue(LoginGuard.isLocalAddress("192.168.1.4"))
    XCTAssertTrue(LoginGuard.isLocalAddress("100.64.0.1"))
    XCTAssertTrue(LoginGuard.isLocalAddress("fd12:3456::1"))
    XCTAssertTrue(LoginGuard.isLocalAddress("fe80::1"))
    XCTAssertFalse(LoginGuard.isLocalAddress("8.8.8.8"))
    XCTAssertFalse(LoginGuard.isLocalAddress("2001:db8::1"))
  }

  final class FakeEngine: ConsoleVoiceEngine {
    var answer: ((Int) -> Void)?
    var calls: [String] = []
    func pttDown(room: Int) {
      calls.append("down \(room)")
      answer?(room)
    }
    func pttUp(room: Int) { calls.append("up \(room)") }
    func sendVoiceFrame(room: Int, opus: [UInt8]) { calls.append("voice \(room) \(opus.count)") }
  }

  final class FakeClient: ConsoleVoiceClient {
    var isOpen = true
    var buffered = 0
    var texts: [String] = []
    var bins: [[UInt8]] = []
    func sendText(_ text: String) { texts.append(text) }
    func sendBinary(_ data: [UInt8]) { bins.append(data) }
    func close(code: Int) { isOpen = false }
  }

  func testConsoleVoiceTalkAndListen() {
    let engine = FakeEngine()
    var now: Int64 = 0
    let cv = ConsoleVoice(engine: engine, nameOf: { "N-\($0)" }, nowMs: { now })
    engine.answer = { cv.onLocal(type: "talking", room: $0, whoShortIdHex: nil) }
    let a = FakeClient()
    let b = FakeClient()
    cv.attach(a)
    cv.attach(b)
    cv.onText(a, #"{"t":"ptt","room":3,"down":true}"#)
    XCTAssertEqual(a.texts.last, #"{"t":"floor","ev":"talking","room":3}"#)
    cv.onText(b, #"{"t":"ptt","room":3,"down":true}"#)
    XCTAssertEqual(b.texts.last, #"{"t":"floor","ev":"busy","room":3,"who":"another console"}"#)
    cv.onBinary(a, [0x01, 3, 1, 2, 3])
    XCTAssertEqual(engine.calls.last, "voice 3 3")
    now = 2_500
    cv.tick()
    XCTAssertEqual(engine.calls.last, "up 3")
    XCTAssertEqual(a.texts.last, #"{"t":"floor","ev":"stopped","room":3}"#)

    cv.onText(b, #"{"t":"listen","room":4}"#)
    cv.onVoice(room: 4, seq: 0x0102_0304, holderShortId: [UInt8](repeating: 0xAA, count: 8), opus: [9])
    XCTAssertEqual(b.bins, [[0x02, 4, 1, 2, 3, 4] + [UInt8](repeating: 0xAA, count: 8) + [9]])
    XCTAssertTrue(a.bins.isEmpty)
    XCTAssertEqual(jsonString("a\"b\\\n\u{2028}"), "\"a\\\"b\\\\\\n\\u2028\"")
  }

  func testWebSocketFraming() {
    XCTAssertEqual(WsFraming.acceptKey("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=") // RFC 6455 1.3
    XCTAssertTrue(WsFraming.isValidKey("dGhlIHNhbXBsZSBub25jZQ=="))
    XCTAssertFalse(WsFraming.isValidKey("short=="))
    XCTAssertEqual(WsFraming.encodeFrame(op: WsOp.text, payload: [1]), [0x81, 1, 1])
    XCTAssertEqual(Array(WsFraming.encodeFrame(op: WsOp.binary, payload: [UInt8](repeating: 0, count: 300)).prefix(4)), [0x82, 126, 1, 44])

    func masked(_ b0: UInt8, _ p: [UInt8]) -> [UInt8] {
      let m: [UInt8] = [1, 2, 3, 4]
      return [b0, 0x80 | UInt8(p.count)] + m + p.enumerated().map { $0.element ^ m[$0.offset & 3] }
    }
    let r = WsFrameReader()
    let hello = masked(0x01, Array("hel".utf8)) + masked(0x80, Array("lo".utf8)) + masked(0x89, [7])
    XCTAssertEqual(r.push(Array(hello.prefix(5))), [])
    XCTAssertEqual(r.push(Array(hello.dropFirst(5))), [.text("hello"), .sendPong([7])])
    XCTAssertEqual(r.push([0x81, 0x01, 0x41]), [.close(code: 1002)]) // unmasked
    XCTAssertTrue(r.isClosed)
    XCTAssertEqual(WsFrameReader().push([0x82, 0xFF, 0, 0, 0, 0, 0, 1, 0, 1]), [.close(code: 1009)])
  }

  // MARK: files, blackbox, maps

  func testBlobStoreVerifiesHashes() {
    let s = BlobStore(dir: tmp)
    let data = Array("hello world".utf8)
    let hash = toHex(Array(Hkdf.sha256(data)))
    XCTAssertEqual(s.stat(hash).state, "missing")
    XCTAssertTrue(s.begin(hash, size: Int64(data.count)))
    XCTAssertEqual(s.stat(hash), .init(state: "partial", size: 11))
    XCTAssertTrue(s.write(hash, offset: 6, bytes: Array(data[6...])))
    XCTAssertFalse(s.write(hash, offset: 10, bytes: [1, 2]))
    XCTAssertTrue(s.write(hash, offset: 0, bytes: Array(data[0..<6])))
    XCTAssertTrue(s.finish(hash))
    XCTAssertEqual(s.read(hash, offset: 6, length: 100), Array("world".utf8))

    let bad = String(repeating: "0", count: 64)
    XCTAssertTrue(s.begin(bad, size: 3))
    XCTAssertTrue(s.write(bad, offset: 0, bytes: [1, 2, 3]))
    XCTAssertFalse(s.finish(bad))
    XCTAssertEqual(s.stat(bad).state, "missing")
    XCTAssertEqual(s.putBytes(data), .init(hash: hash, size: 11))
    XCTAssertNil(s.putBytes([]))
    XCTAssertEqual(s.stat("../etc").state, "missing")
  }

  func testBlackboxRecordsListsReadsAndPrunes() {
    let bb = BlackboxStore(dir: tmp, maxTotalBytes: 400)
    let sid = [UInt8](repeating: 0xAB, count: 8)
    XCTAssertTrue(bb.begin(.RX, roomId: 7, talkerShortId: sid, wallMs: 1000))
    XCTAssertTrue(bb.packet(.RX, roomId: 7, seq: 2, wallMs: 1040, payload: [2, 2]))
    XCTAssertTrue(bb.packet(.RX, roomId: 7, seq: 1, wallMs: 1020, payload: [1]))
    XCTAssertTrue(bb.packet(.RX, roomId: 7, seq: 1, wallMs: 1021, payload: [1]))
    XCTAssertTrue(bb.list().isEmpty) // still open
    bb.end(.RX, roomId: 7, wallMs: 1100)
    let info = bb.list()
    XCTAssertEqual(info.count, 1)
    XCTAssertEqual(info[0].packets, 3)
    XCTAssertEqual(info[0].durationMs, 100)
    XCTAssertEqual(info[0].talkerShortIdHex, "abababababababab")
    XCTAssertEqual(bb.read(info[0].id)?.map(\.seq), [1, 2])
    XCTAssertNil(bb.read("../x"))

    XCTAssertTrue(bb.begin(.TX, roomId: 7, talkerShortId: sid, wallMs: 2000))
    bb.end(.TX, roomId: 7, wallMs: 2100) // empty burst is dropped
    XCTAssertEqual(bb.list().count, 1)

    for i in 0..<5 {
      bb.begin(.TX, roomId: 1, talkerShortId: sid, wallMs: Int64(3000 + i * 1000))
      bb.packet(.TX, roomId: 1, seq: 0, wallMs: Int64(3000 + i * 1000), payload: [UInt8](repeating: 1, count: 60))
      bb.end(.TX, roomId: 1, wallMs: Int64(3020 + i * 1000))
    }
    XCTAssertLessThanOrEqual(bb.totalBytes(), 400)
    XCTAssertEqual(bb.list().first?.startWallMs, 7000) // newest kept, oldest gone
    XCTAssertFalse(bb.list().contains { $0.startWallMs == 1000 })
  }

  func testMapProbe() {
    var h = [UInt8](repeating: 0, count: 127)
    h.replaceSubrange(0..<7, with: Array("PMTiles".utf8))
    h[7] = 3
    h[99] = 1
    h[100] = 2
    h[101] = 14
    func put(_ o: Int, _ v: Int32) {
      let u = UInt32(bitPattern: v)
      for k in 0..<4 { h[o + k] = UInt8(truncatingIfNeeded: u >> (8 * UInt32(k))) }
    }
    put(102, 800_000_000)
    put(106, 60_000_000)
    put(110, 810_000_000)
    put(114, 70_000_000)
    let p = MapFileProbe.probePmtiles(h)
    XCTAssertEqual(p?.format, "pbf")
    XCTAssertEqual(p?.bounds, [80, 6, 81, 7])
    h[7] = 2
    XCTAssertNil(MapFileProbe.probePmtiles(h))
    XCTAssertTrue(MapFileProbe.isSqlite(Array("SQLite format 3".utf8) + [0, 1]))
    let m = MapFileProbe.fromMbtilesMetadata(["format": "JPEG", "minzoom": " 3", "bounds": "79.5, 5.9, 81.9, 9.9"])
    XCTAssertEqual(m, MapFileInfo(kind: "mbtiles", format: "jpg", minZoom: 3, maxZoom: 14, bounds: [79.5, 5.9, 81.9, 9.9]))
    XCTAssertNil(MapFileProbe.fromMbtilesMetadata(["format": "gif"]))
  }
}
