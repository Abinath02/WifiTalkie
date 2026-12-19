import XCTest

@testable import WtEngineCore

final class FloorReducerTests: XCTestCase {
  private func config(_ o: [String: Any]) -> FloorConfig {
    FloorConfig(
      roomId: o.u32("roomId"), localShortId: hex(o["localShortIdHex"]), localPriority: o.u8("localPriority"),
      heartbeatIntervalMs: o.i64("heartbeatIntervalMs"), watchdogMs: o.i64("watchdogMs"),
      contentionWindowMs: o.i64("contentionWindowMs"), maxTalkMs: o.i64("maxTalkMs"))
  }

  private func event(_ o: [String: Any]) -> FloorEvent {
    switch o.str("type") {
    case "PTT_DOWN": return .pttDown(priority: o.isNull("priority") ? nil : o.u8("priority"))
    case "PTT_UP": return .pttUp
    case "TICK": return .tick
    case "RX_FLOOR":
      return .rxFloor(
        FloorPacket(
          header: CommonHeader(flags: 0, senderShortId: hex(o["senderShortIdHex"]), roomId: o.u32("roomId"), keyEpoch: 0, sessionId: 1),
          action: o.u8("action"), priority: o.u8("priority"), floorSeq: o.u16("floorSeq"), seq: o.u32("seq")))
    case "RX_VOICE":
      return .rxVoice(senderShortId: hex(o["senderShortIdHex"]), floorSeq: o.isNull("floorSeq") ? nil : o.u16("floorSeq"))
    default:
      XCTFail("unknown event \(o)")
      return .tick
    }
  }

  private func effect(_ o: [String: Any]) -> FloorEffect {
    switch o.str("type") {
    case "SEND_FLOOR":
      return .sendFloor(action: o.u8("action"), priority: o.u8("priority"), floorSeq: o.u16("floorSeq"), repeat: o.int("repeat"))
    case "START_CAPTURE": return .startCapture
    case "STOP_CAPTURE": return .stopCapture
    case "START_PLAYBACK": return .startPlayback(holder: hex(o["holderHex"]))
    case "STOP_PLAYBACK": return .stopPlayback
    case "EMIT_BUSY": return .emitBusy(holder: hex(o["holderHex"]))
    case "EMIT_FLOOR_LOST": return .emitFloorLost(winner: hex(o["winnerHex"]))
    case "EMIT_IDLE": return .emitIdle
    default:
      XCTFail("unknown effect \(o)")
      return .emitIdle
    }
  }

  func testAllHandDerivedScenarios() throws {
    let scenarios = try Vectors.load("floor.json").arr("scenarios")
    XCTAssertEqual(scenarios.count, 11)
    for sc in scenarios {
      let name = sc.str("name")
      var state = FloorReducer.createInitialState(config: config(sc.obj("config")))
      for (i, step) in sc.arr("steps").enumerated() {
        let at = step.i64("atMs")
        let t = FloorReducer.reduce(state, event(step.obj("event")), nowMs: at)
        state = t.state
        let ctx = "\(name) step=\(i)"
        let exp = step.obj("expectState")
        XCTAssertEqual(state.status.rawValue, exp.str("status"), ctx)
        if exp.isNull("holderHex") {
          XCTAssertNil(state.holder, ctx)
        } else {
          guard let h = state.holder else { return XCTFail("\(ctx) holder nil") }
          XCTAssertEqual(toHex(h.shortId), exp.str("holderHex"), ctx)
          if !exp.isNull("priority") { XCTAssertEqual(h.priority, exp.u8("priority"), ctx) }
          if exp.keys.contains("floorSeq") {
            XCTAssertEqual(h.floorSeq, exp.isNull("floorSeq") ? nil : exp.u16("floorSeq"), ctx)
          }
          if !exp.isNull("startedMs") { XCTAssertEqual(h.startedMs, exp.i64("startedMs"), ctx) }
          if !exp.isNull("lastHeardMs") { XCTAssertEqual(h.lastHeardMs, exp.i64("lastHeardMs"), ctx) }
        }
        XCTAssertEqual(t.effects, step.arr("expectEffects").map(effect), ctx)
      }
    }
  }

  func testAllGoldenTracesMatchTheTypeScriptOracle() throws {
    let root = try Vectors.load("floor_traces.json")
    let traces = root.arr("traces")
    XCTAssertEqual(traces.count, root.int("traceCount"))
    XCTAssertEqual(traces.count, 310)
    var steps = 0
    for tr in traces {
      let seed = tr.int("seed")
      let initial = tr.isNull("initialLocalFloorSeq") ? 0 : tr.u16("initialLocalFloorSeq")
      var state = FloorReducer.createInitialState(config: config(tr.obj("config")), initialLocalFloorSeq: initial)
      for (i, step) in tr.arr("steps").enumerated() {
        let at = step.i64("atMs")
        let t = FloorReducer.reduce(state, event(step.obj("event")), nowMs: at)
        state = t.state
        steps += 1
        let ctx = "seed=\(seed) step=\(i)"
        let exp = step.obj("expectState")
        XCTAssertEqual(state.status.rawValue, exp.str("status"), ctx)
        XCTAssertEqual(state.localFloorSeq, exp.u16("localFloorSeq"), ctx)
        XCTAssertEqual(state.lastHeartbeatSentMs, exp.isNull("lastHeartbeatSentMs") ? nil : exp.i64("lastHeartbeatSentMs"), ctx)
        if exp.isNull("holder") {
          XCTAssertNil(state.holder, ctx)
        } else {
          let h = exp.obj("holder")
          XCTAssertEqual(
            state.holder,
            FloorHolder(
              shortId: hex(h["shortIdHex"]), priority: h.u8("priority"), floorSeq: h.isNull("floorSeq") ? nil : h.u16("floorSeq"),
              lastHeardMs: h.i64("lastHeardMs"), startedMs: h.i64("startedMs")), ctx)
        }
        var peers: [String: PeerFloorSeqRecord] = [:]
        for (k, v) in exp.obj("peerLastFloorSeq") {
          let r = v as? [String: Any] ?? [:]
          peers[k] = PeerFloorSeqRecord(floorSeq: r.u16("floorSeq"), ended: (r["ended"] as? Bool) ?? false)
        }
        XCTAssertEqual(state.peerLastFloorSeq, peers, ctx)
        XCTAssertEqual(t.effects, step.arr("expectEffects").map(effect), ctx)
      }
    }
    XCTAssertEqual(steps, root.int("totalSteps"))
    XCTAssertGreaterThan(steps, 3000)
  }

  private func floorPacket(_ sender: String, _ room: UInt32, _ action: UInt8, priority: UInt8 = 0, floorSeq: UInt16 = 1, seq: UInt32 = 1) -> FloorEvent {
    .rxFloor(
      FloorPacket(
        header: CommonHeader(flags: 0, senderShortId: ProtocolHelpers.hexToBytes(sender)!, roomId: room, keyEpoch: 0, sessionId: 1),
        action: action, priority: priority, floorSeq: floorSeq, seq: seq))
  }

  func testUnsignedTieBreakAndWrap() {
    let id7f = "7f00000000000001"
    let id80 = "8000000000000001"
    var high = FloorReducer.createInitialState(config: FloorConfig(roomId: 10, localShortId: ProtocolHelpers.hexToBytes(id80)!))
    high = FloorReducer.reduce(high, .pttDown(), nowMs: 1000).state
    let lose = FloorReducer.reduce(high, floorPacket(id7f, 10, FloorAction.start), nowMs: 1100)
    XCTAssertEqual(lose.state.status, .RECEIVING)
    let w = ProtocolHelpers.hexToBytes(id7f)!
    XCTAssertEqual(lose.effects, [.stopCapture, .emitFloorLost(winner: w), .startPlayback(holder: w)])

    var wrap = FloorReducer.createInitialState(config: FloorConfig(roomId: 5, localShortId: [UInt8](repeating: 1, count: 8)), initialLocalFloorSeq: 65535)
    let t = FloorReducer.reduce(wrap, .pttDown(), nowMs: 1000)
    XCTAssertEqual(t.state.localFloorSeq, 0)
    XCTAssertEqual(t.effects.first, .sendFloor(action: FloorAction.start, priority: 0, floorSeq: 0, repeat: 3))
    wrap = FloorReducer.reduce(t.state, .pttUp, nowMs: 1100).state
    XCTAssertEqual(FloorReducer.reduce(wrap, .pttDown(), nowMs: 1200).state.localFloorSeq, 1)
  }

  func testGhostVoiceAfterStopIsNotReadopted() {
    let remote = "0202020202020202"
    let rb = ProtocolHelpers.hexToBytes(remote)!
    var s = FloorReducer.createInitialState(config: FloorConfig(roomId: 42, localShortId: [UInt8](repeating: 1, count: 8)))
    s = FloorReducer.reduce(s, floorPacket(remote, 42, FloorAction.start, floorSeq: 5), nowMs: 1000).state
    s = FloorReducer.reduce(s, floorPacket(remote, 42, FloorAction.stop, floorSeq: 5, seq: 2), nowMs: 1200).state
    let ghost = FloorReducer.reduce(s, .rxVoice(senderShortId: rb, floorSeq: nil), nowMs: 1250)
    XCTAssertEqual(ghost.state.status, .IDLE)
    XCTAssertTrue(ghost.effects.isEmpty)
    let newer = FloorReducer.reduce(ghost.state, .rxVoice(senderShortId: rb, floorSeq: 6), nowMs: 1300)
    XCTAssertEqual(newer.effects, [.startPlayback(holder: rb)])
  }

  func testFloorSeqSeed() {
    XCTAssertEqual(FloorSeqSeed.seed(for: nil), 0)
    XCTAssertEqual(FloorSeqSeed.seed(for: 10), 26)
    XCTAssertEqual(FloorSeqSeed.seed(for: 65530), 10)
  }
}
