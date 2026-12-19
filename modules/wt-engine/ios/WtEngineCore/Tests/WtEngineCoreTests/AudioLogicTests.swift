import Foundation
import XCTest

@testable import WtEngineCore

/// Same cases as VoiceGateTest.kt, Decimator3Test.kt, FloorCueTrackerTest.kt, OpusConfigTest.kt.
final class AudioLogicTests: XCTestCase {
  private func p(_ i: Int) -> [UInt8] { [UInt8(i)] }
  private func ids(_ l: [[UInt8]]) -> [Int] { l.map { Int($0[0]) } }

  func testHysteresis() {
    let v = VadHysteresis(openProb: 0.6, closeProb: 0.3, attackFrames: 2)
    XCTAssertEqual([0.9, 0.9, 0.4, 0.2, 0.9, 0.7].map { v.update(Float($0)) }, [false, true, true, false, false, true])
  }

  func testTxGateManualTrimOff() {
    let g = TxGate(trim: false)
    _ = g.offer(p(1), speech: false)
    XCTAssertTrue(g.startBurst(sendPreRoll: false).isEmpty)
    XCTAssertEqual(ids(g.offer(p(2), speech: false)), [2])
    XCTAssertEqual(ids(g.offer(p(3), speech: true)), [3])
  }

  func testTxGateTrimAndResume() {
    let g = TxGate(trim: true, preRollFrames: 2, hangoverFrames: 3)
    _ = g.startBurst(sendPreRoll: false)
    XCTAssertEqual(ids(g.offer(p(1), speech: true)), [1])
    for i in 2...4 { XCTAssertEqual(ids(g.offer(p(i), speech: false)), [i]) }
    for i in 5...9 { XCTAssertTrue(g.offer(p(i), speech: false).isEmpty) }
    XCTAssertEqual(ids(g.offer(p(10), speech: true)), [8, 9, 10])
    XCTAssertEqual(g.trimmedFrames, 3)
    XCTAssertEqual(ids(g.offer(p(11), speech: false)), [11])
  }

  func testTxGateVoxPreRollAndHeldTrimmed() {
    let g = TxGate(trim: true, preRollFrames: 2, voxPreRollFrames: 4)
    g.setVoxPreRoll(true)
    for i in 1...6 { XCTAssertTrue(g.offer(p(i), speech: i > 3).isEmpty) }
    XCTAssertEqual(ids(g.startBurst(sendPreRoll: true)), [3, 4, 5, 6])
    XCTAssertEqual(ids(g.offer(p(7), speech: true)), [7])
    g.stopBurst()
    XCTAssertFalse(g.inBurst)
    XCTAssertTrue(g.offer(p(8), speech: true).isEmpty)

    let h = TxGate(trim: true, preRollFrames: 2, hangoverFrames: 0)
    _ = h.startBurst(sendPreRoll: false)
    _ = h.offer(p(1), speech: false)
    _ = h.offer(p(2), speech: false)
    h.countHeldAsTrimmed()
    h.stopBurst()
    XCTAssertEqual(h.trimmedFrames, 2)
  }

  func testVox() {
    let v = VoxController(attackFrames: 3, hangoverMs: 1_000, guardMs: 500)
    var t: Int64 = 10_000
    XCTAssertEqual(v.onFrame(speech: true, nowMs: t, channelFree: true), .none)
    t += 20
    XCTAssertEqual(v.onFrame(speech: true, nowMs: t, channelFree: true), .none)
    t += 20
    XCTAssertEqual(v.onFrame(speech: true, nowMs: t, channelFree: true), .press)
    t += 500
    XCTAssertEqual(v.onFrame(speech: true, nowMs: t, channelFree: false), .none)
    t += 980
    XCTAssertEqual(v.onFrame(speech: false, nowMs: t, channelFree: false), .none)
    t += 20
    XCTAssertEqual(v.onFrame(speech: false, nowMs: t, channelFree: false), .release)

    let g = VoxController(attackFrames: 1, hangoverMs: 1_000, guardMs: 500)
    XCTAssertEqual(g.onFrame(speech: true, nowMs: 1_000, channelFree: false), .none)
    g.noteRx(nowMs: 1_000)
    XCTAssertEqual(g.onFrame(speech: true, nowMs: 1_400, channelFree: true), .none)
    XCTAssertEqual(g.onFrame(speech: true, nowMs: 1_500, channelFree: true), .press)
  }

  private func gainDb(_ freq: Double) -> Double {
    let d = Decimator3()
    var frame = [Float](repeating: 0, count: 960)
    var out = [Float](repeating: 0, count: 320)
    var t = 0.0
    var acc = 0.0
    var n = 0
    for f in 0..<50 {
      for i in 0..<960 {
        frame[i] = Float(10_000 * sin(2 * Double.pi * freq * t / 48_000))
        t += 1
      }
      let got = d.process(frame, inLen: 960, out: &out)
      if f >= 5 {
        acc += Pcm16.meanSquare(out, n: got) * Double(got)
        n += got
      }
    }
    return 20 * log10(sqrt(acc / Double(n)) / (10_000 / sqrt(2)))
  }

  func testDecimatorPassbandAndStopband() {
    for f in [200.0, 1_000, 3_000, 5_000] { XCTAssertLessThan(abs(gainDb(f)), 0.5, "\(f) Hz") }
    for f in [9_000.0, 12_000, 20_000] { XCTAssertLessThan(gainDb(f), -40, "\(f) Hz") }
    let d = Decimator3()
    var out = [Float](repeating: 0, count: 320)
    let dc = [Float](repeating: 1_000, count: 960)
    d.process(dc, inLen: 960, out: &out)
    d.process(dc, inLen: 960, out: &out)
    for v in out { XCTAssertEqual(v, 1_000, accuracy: 0.5) }
  }

  func testPcm16AndOpusHead() {
    var b = [UInt8](repeating: 0, count: 6)
    Pcm16.toBytes([40_000, -40_000, 258], n: 3, dst: &b)
    XCTAssertEqual(b, [0xFF, 0x7F, 0x00, 0x80, 0x02, 0x01])
    XCTAssertEqual(Pcm16.dbfs(0), -90)
    XCTAssertEqual(Pcm16.dbfs(32768.0 * 32768.0), 0, accuracy: 1e-9)

    let h = OpusConfig.opusHead()
    XCTAssertEqual(h.count, 19)
    XCTAssertEqual(String(decoding: h[0..<8], as: UTF8.self), "OpusHead")
    XCTAssertEqual(Array(h[8...]), [1, 1, 0x38, 0x01, 0x80, 0x3E, 0, 0, 0, 0, 0])
    XCTAssertEqual(OpusConfig.peakDbfs([UInt8](repeating: 0, count: 640), offset: 0, length: 640), -90)
    XCTAssertEqual(OpusConfig.peakDbfs([0x00, 0x80, 0, 0], offset: 0, length: 4), 0, accuracy: 1e-9)
    XCTAssertEqual(OpusConfig.peakDbfs([0x00, 0x40, 0, 0], offset: 0, length: 4), -6.0206, accuracy: 1e-3)
  }

  func testFloorCues() {
    let t = FloorCueTracker()
    XCTAssertNil(t.onFloor(roomId: 1, status: "IDLE", eventKind: "state", nowMs: 0))
    XCTAssertEqual(t.onFloor(roomId: 1, status: "TALKING", eventKind: "state", nowMs: 10), .TALK_PERMIT)
    XCTAssertNil(t.onFloor(roomId: 1, status: "TALKING", eventKind: "state", nowMs: 20))
    XCTAssertEqual(t.onFloor(roomId: 1, status: "IDLE", eventKind: "idle", nowMs: 30), .TALK_END)

    let b = FloorCueTracker(busyRepeatMs: 800)
    XCTAssertEqual(b.onFloor(roomId: 1, status: "RECEIVING", eventKind: "busy", nowMs: 0), .BUSY)
    XCTAssertNil(b.onFloor(roomId: 1, status: "RECEIVING", eventKind: "busy", nowMs: 500))
    XCTAssertEqual(b.onFloor(roomId: 2, status: "RECEIVING", eventKind: "busy", nowMs: 500), .BUSY)
    XCTAssertEqual(b.onFloor(roomId: 1, status: "RECEIVING", eventKind: "busy", nowMs: 900), .BUSY)

    let pre = FloorCueTracker()
    _ = pre.onFloor(roomId: 1, status: "TALKING", eventKind: "state", nowMs: 0)
    XCTAssertTrue(pre.offer(roomId: 1, status: "RECEIVING", eventKind: "state", nowMs: 10))
    XCTAssertFalse(pre.offer(roomId: 1, status: "RECEIVING", eventKind: "floor_lost", nowMs: 10))
    XCTAssertEqual(pre.flush(), .FLOOR_LOST)
    XCTAssertNil(pre.flush())

    XCTAssertTrue(ListenRoomFilter.isHeard(listenRoomId: nil, roomId: 3, listenRoomHasKey: true))
    XCTAssertFalse(ListenRoomFilter.isHeard(listenRoomId: 2, roomId: 3, listenRoomHasKey: true))
    XCTAssertTrue(ListenRoomFilter.isHeard(listenRoomId: 2, roomId: 3, listenRoomHasKey: false))
  }
}
