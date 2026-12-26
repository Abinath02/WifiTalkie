// The features around voice on whole in-memory phones: blackbox, man-down and alerts.
import XCTest

@testable import WtEngineCore

private let room: UInt32 = 7

extension RuntimeTests {
  // MARK: blackbox

  func testBlackboxRecordsBothSides() {
    bringUp(a, b)
    for p in [a!, b!] { XCTAssertEqual(reason(call { p.runtime.setBlackboxEnabled(true, $0) }), "ok") }
    // b plays another channel, but its blackbox keeps this one too.
    let other = String(repeating: "77", count: 32)
    XCTAssertEqual(reason(call { self.b.runtime.setRoomKey(roomId: 9, keyEpoch: 0, keyHex: other, $0) }), "ok")
    _ = call { self.b.runtime.setListenRoom(9, $0) }

    XCTAssertEqual(reason(call { self.a.runtime.pttDown(roomId: room, priority: nil, $0) }), "ok")
    for i in 0..<5 {
      a.runtime.sendCapturedVoice(roomId: room, packet: [UInt8(i), 1, 2])
      lan.queue.run(20)
    }
    XCTAssertTrue(a.runtime.blackbox.store.list().isEmpty, "still being recorded")
    _ = call { self.a.runtime.pttUp(roomId: room, $0) }
    lan.queue.run(1_000)

    for (p, direction) in [(a!, "tx"), (b!, "rx")] {
      let bursts = p.runtime.blackbox.list().arr("bursts")
      XCTAssertEqual(bursts.count, 1, direction)
      let burst = bursts.first ?? [:]
      XCTAssertEqual(burst.str("direction"), direction)
      XCTAssertEqual(burst.str("talkerShortIdHex"), a.shortIdHex)
      XCTAssertEqual(p.runtime.blackbox.store.read(burst.str("id"))?.map(\.payload), (0..<5).map { [UInt8($0), 1, 2] })
    }
    XCTAssertTrue(b.audio.heard.isEmpty)

    // Playing, and everything that ends it.
    let id = a.runtime.blackbox.list().arr("bursts")[0].str("id")
    XCTAssertEqual(reason(call { self.a.runtime.playBurst(id, $0) }), "ok")
    XCTAssertEqual(a.runtime.burstState().str("playingId"), id)
    _ = call { self.a.runtime.pttDown(roomId: room, priority: nil, $0) }
    XCTAssertTrue(a.runtime.burstState().isNull("playingId"), "talking ends the playback")
    _ = call { self.a.runtime.pttUp(roomId: room, $0) }
    _ = call { self.a.runtime.playBurst(id, $0) }
    XCTAssertEqual(call { self.a.runtime.deleteBurst(id, $0) }.int("deleted"), 1)
    XCTAssertTrue(a.runtime.burstState().isNull("playingId"))
    XCTAssertEqual(reason(call { self.a.runtime.playBurst(id, $0) }), "NOT_FOUND")
    XCTAssertEqual(call { self.a.runtime.deleteBurst("../x", $0) }["ok"] as? Bool, false)
    XCTAssertEqual(call { self.b.runtime.deleteBurst(nil, $0) }.int("deleted"), 1)
  }

  func testBlackboxOffAndStopFinishOpenBursts() {
    bringUp(a, b)
    _ = call { self.a.runtime.setBlackboxEnabled(true, $0) }
    _ = call { self.a.runtime.pttDown(roomId: room, priority: nil, $0) }
    a.runtime.sendCapturedVoice(roomId: room, packet: [1])
    _ = call { self.a.runtime.setBlackboxEnabled(false, $0) }
    XCTAssertFalse(a.runtime.blackbox.enabled)
    XCTAssertEqual(a.runtime.blackbox.store.list().count, 1)
    a.runtime.sendCapturedVoice(roomId: room, packet: [2])
    _ = call { self.a.runtime.pttUp(roomId: room, $0) }
    XCTAssertEqual(a.runtime.blackbox.store.list().count, 1)

    _ = call { self.a.runtime.setBlackboxEnabled(true, $0) }
    lan.queue.run(1_000)
    _ = call { self.a.runtime.pttDown(roomId: room, priority: nil, $0) }
    a.runtime.sendCapturedVoice(roomId: room, packet: [3])
    _ = call { self.a.runtime.stop($0) }
    XCTAssertEqual(a.runtime.blackbox.store.list().count, 2, "going offline ends the recording")
  }

  // MARK: man-down

  private func still(_ p: FakePhone, seconds: Int) {
    for _ in 0..<(seconds * 5) {
      p.motion.onSample?(0, 0, 9.81)
      lan.queue.run(200)
    }
  }

  private func safetyStates(_ p: FakePhone) -> [String] { events(p, "safety").map { $0.str("state") } }

  func testManDownCountsDownAndTriggers() {
    a.runtime.safety.setManDownEnabled(true)
    lan.queue.run()
    XCTAssertNil(a.motion.onSample, "only while online")
    bringUp(a)
    XCTAssertNotNil(a.motion.onSample)
    still(a, seconds: 95)
    XCTAssertEqual(safetyStates(a), ["prealarm"])
    let alarm = events(a, "safety").first ?? [:]
    XCTAssertEqual(alarm.str("reason"), "mandown")
    XCTAssertEqual(alarm.i64("deadlineMs") - alarm.i64("tsMs"), 30_000)
    XCTAssertEqual(a.alerts.shown["wt.prealarm"]?.kind, .prealarm)
    XCTAssertEqual(a.audio.sirens, 1)

    a.runtime.safety.imOk()
    lan.queue.run(40_000)
    XCTAssertEqual(safetyStates(a), ["prealarm", "ok"], "an answered alarm sends nothing")
    XCTAssertTrue(a.alerts.shown.isEmpty)

    still(a, seconds: 95)
    lan.queue.run(31_000)
    XCTAssertEqual(safetyStates(a), ["prealarm", "ok", "prealarm", "trigger"])
    still(a, seconds: 200)
    XCTAssertEqual(events(a, "safety").count, 4, "one alarm until it is answered")
  }

  func testManDownSwitchedOffOrOfflineCancelsTheCountdown() {
    a.runtime.safety.setManDownEnabled(true)
    bringUp(a)
    still(a, seconds: 95)
    a.runtime.safety.setManDownEnabled(false)
    lan.queue.run(40_000)
    XCTAssertEqual(safetyStates(a), ["prealarm", "ok"])
    XCTAssertNil(a.motion.onSample)

    a.runtime.safety.setManDownEnabled(true)
    lan.queue.run()
    still(a, seconds: 95)
    _ = call { self.a.runtime.stop($0) }
    lan.queue.run(40_000)
    XCTAssertEqual(safetyStates(a), ["prealarm", "ok", "prealarm", "ok"])
    XCTAssertTrue(a.alerts.shown.isEmpty)
    XCTAssertNil(a.motion.onSample)
  }

  func testRemindersAreScheduledOnceAndRemoved() {
    let s = a.runtime.safety
    func item(_ id: String, _ at: Double) -> JsMap { ["id": id, "atMs": at, "title": "Late", "text": "x"] }
    func set(_ items: [JsMap]) -> String? { reason(s.setReminders(JsArgs(["items": items]))) }
    XCTAssertEqual(set([item("a", 0), item("b", 9e15), item("a", 1), ["id": "broken"]]), "ok")
    XCTAssertEqual(a.alerts.planned["wt.rem.a"], 0)
    XCTAssertEqual(a.alerts.planned.count, 2)
    // The same list again, as after every chat message.
    _ = set([item("a", 0), item("b", 9e15)])
    XCTAssertEqual(a.alerts.schedules, 2)
    _ = set([item("b", 9e15)])
    XCTAssertEqual(Array(a.alerts.planned.keys), ["wt.rem.b"])
    // Notifications off: tried again later.
    a.alerts.allowed = false
    _ = set([item("c", 0)])
    XCTAssertTrue(a.alerts.planned.isEmpty)
    a.alerts.allowed = true
    _ = set([item("c", 0)])
    XCTAssertEqual(Array(a.alerts.planned.keys), ["wt.rem.c"])
    _ = set([])
    XCTAssertTrue(a.alerts.planned.isEmpty)
    // Offline and online again: a shown one is not repeated, a planned one is planned again.
    let count = a.alerts.schedules
    _ = set([item("c", 0), item("d", 9e15)])
    XCTAssertEqual(Array(a.alerts.planned.keys), ["wt.rem.d"])
    _ = set([])
    _ = set([item("d", 9e15)])
    XCTAssertEqual(a.alerts.schedules, count + 2)
    XCTAssertEqual(reason(s.setReminders(JsArgs(nil))), "INVALID_PARAMS")
  }

  func testAlerts() {
    let s = a.runtime.safety
    XCTAssertEqual(reason(s.postSos(key: -3, title: String(repeating: "t", count: 200), text: "x")), "ok")
    lan.queue.run()
    XCTAssertEqual(a.audio.sirens, 1)
    XCTAssertEqual(a.alerts.shown["wt.sos.97"]?.title.count, 80)
    XCTAssertEqual(reason(s.postMessage(key: 5, title: "Team", text: "hi")), "ok")
    XCTAssertEqual(reason(s.postMessage(key: 5, title: "Team", text: "again")), "ok")
    XCTAssertEqual(a.alerts.shown.count, 2)
    s.cancelMessages()
    XCTAssertEqual(Array(a.alerts.shown.keys), ["wt.sos.97"])
    s.cancelSos(key: -3)
    XCTAssertTrue(a.alerts.shown.isEmpty)
    // "Everybody out" sounds again and again until someone answers.
    XCTAssertEqual(reason(s.postEvacuation(title: "OUT", text: "x")), "ok")
    XCTAssertEqual(a.alerts.shown["wt.out.0"]?.kind, .alarm)
    XCTAssertEqual(a.alerts.planned.count, 20)
    XCTAssertEqual(a.alerts.planned["wt.out.20"], 600_000)
    s.cancelEvacuation()
    XCTAssertNil(a.alerts.shown["wt.out.0"])
    XCTAssertTrue(a.alerts.planned.isEmpty)
    a.alerts.allowed = false
    XCTAssertEqual(reason(s.postEvacuation(title: "", text: "")), "NOTIFICATIONS_OFF")
    XCTAssertTrue(a.alerts.planned.isEmpty)
    XCTAssertEqual(reason(s.postMessage(key: 1, title: "", text: "")), "NOTIFICATIONS_OFF")
    _ = s.postSos(key: Int64.min, title: "", text: "")
    XCTAssertTrue(a.alerts.shown.isEmpty)
  }
}
