import XCTest

@testable import WtEngineCore

/// Same cases as VoiceJitterBufferTest.kt.
final class VoiceJitterBufferTests: XCTestCase {
  private func p(_ s: UInt32) -> [UInt8] { [UInt8(truncatingIfNeeded: s)] }

  private func pop(_ jb: VoiceJitterBuffer) -> String {
    switch jb.pop() {
    case .waiting: return "W"
    case .frame(let s, _): return "F\(s)"
    case .missing(let s): return "M\(s)"
    }
  }

  func testPrebuffersThenPlaysInOrder() {
    let jb = VoiceJitterBuffer(targetFrames: 3)
    jb.push(seq: 10, payload: p(10))
    XCTAssertEqual(pop(jb), "W")
    jb.push(seq: 11, payload: p(11))
    XCTAssertEqual(pop(jb), "W")
    jb.push(seq: 12, payload: p(12))
    XCTAssertEqual(pop(jb), "F10")
    jb.push(seq: 13, payload: p(13))
    XCTAssertEqual([pop(jb), pop(jb), pop(jb)], ["F11", "F12", "F13"])
    let s = jb.snapshot()
    XCTAssertEqual([s.received, s.played, s.concealed], [4, 4, 0])
  }

  func testReorderedFramesKeepPayload() {
    let jb = VoiceJitterBuffer(targetFrames: 3)
    jb.push(seq: 2, payload: p(2))
    jb.push(seq: 0, payload: p(0))
    jb.push(seq: 1, payload: p(1))
    XCTAssertEqual(jb.pop(), .frame(seq: 0, payload: p(0)))
    XCTAssertEqual([pop(jb), pop(jb)], ["F1", "F2"])
  }

  func testDuplicatesAndLateDropped() {
    let jb = VoiceJitterBuffer(targetFrames: 2)
    jb.push(seq: 5, payload: p(5))
    jb.push(seq: 5, payload: p(5))
    jb.push(seq: 6, payload: p(6))
    XCTAssertEqual(pop(jb), "F5")
    jb.push(seq: 5, payload: p(5))
    jb.push(seq: 4, payload: p(4))
    XCTAssertEqual(pop(jb), "F6")
    XCTAssertEqual(jb.snapshot().duplicateDropped, 1)
    XCTAssertEqual(jb.snapshot().lateDropped, 2)
  }

  func testLostFrameConcealedOnce() {
    let jb = VoiceJitterBuffer(targetFrames: 2)
    for s: UInt32 in [0, 1, 3] { jb.push(seq: s, payload: p(s)) }
    XCTAssertEqual([pop(jb), pop(jb), pop(jb), pop(jb)], ["F0", "F1", "M2", "F3"])
    XCTAssertEqual(jb.snapshot().concealed, 1)
  }

  func testUnderrunConcealsThenRebuffers() {
    let jb = VoiceJitterBuffer(targetFrames: 2, maxConsecutiveMissing: 3)
    jb.push(seq: 0, payload: p(0))
    jb.push(seq: 1, payload: p(1))
    XCTAssertEqual([pop(jb), pop(jb), pop(jb), pop(jb), pop(jb), pop(jb)], ["F0", "F1", "M2", "M2", "M2", "W"])
    XCTAssertEqual(jb.snapshot().rebuffers, 1)
    jb.push(seq: 5, payload: p(5))
    XCTAssertEqual(pop(jb), "W")
    jb.push(seq: 6, payload: p(6))
    XCTAssertEqual(pop(jb), "F5")
  }

  func testLongGapSkipped() {
    let jb = VoiceJitterBuffer(targetFrames: 2, maxConsecutiveMissing: 5)
    jb.push(seq: 0, payload: p(0))
    jb.push(seq: 1, payload: p(1))
    XCTAssertEqual(pop(jb), "F0")
    jb.push(seq: 40, payload: p(40))
    XCTAssertEqual([pop(jb), pop(jb)], ["F1", "F40"])
    XCTAssertEqual(jb.snapshot().concealed, 0)
  }

  func testOverflowDropsOldest() {
    let jb = VoiceJitterBuffer(targetFrames: 2, maxFrames: 4)
    for s: UInt32 in 0...5 { jb.push(seq: s, payload: p(s)) }
    XCTAssertEqual(jb.snapshot().overflowDropped, 2)
    XCTAssertEqual(jb.depth, 4)
    XCTAssertEqual([pop(jb), pop(jb)], ["F2", "F3"])
    for s: UInt32 in 6...9 { jb.push(seq: s, payload: p(s)) }
    XCTAssertEqual(pop(jb), "F6")
  }

  func testU32Wrap() {
    let jb = VoiceJitterBuffer(targetFrames: 3)
    for s: UInt32 in [0xFFFF_FFFE, 0xFFFF_FFFF, 0, 1] { jb.push(seq: s, payload: p(s)) }
    XCTAssertEqual([pop(jb), pop(jb), pop(jb), pop(jb)], ["F4294967294", "F4294967295", "F0", "F1"])
    XCTAssertEqual(jb.snapshot().lateDropped, 0)
  }

  func testBacklogTrimmedToCatchUpThreshold() {
    let jb = VoiceJitterBuffer(targetFrames: 3, catchUpAboveFrames: 5)
    for s: UInt32 in 0...2 { jb.push(seq: s, payload: p(s)) }
    XCTAssertEqual(pop(jb), "F0")
    for s: UInt32 in 3...11 { jb.push(seq: s, payload: p(s)) }
    XCTAssertEqual(jb.depth, 11)
    XCTAssertEqual([pop(jb), pop(jb), pop(jb), pop(jb)], ["F2", "F4", "F6", "F7"])
    XCTAssertEqual(jb.depth, 4)
    XCTAssertEqual(pop(jb), "F8")
    XCTAssertEqual(jb.snapshot().trimmed, 3)
    XCTAssertEqual(jb.snapshot().concealed, 0)
  }

  func testStallKeepsTheSlot() {
    let jb = VoiceJitterBuffer(targetFrames: 2)
    jb.push(seq: 0, payload: p(0))
    jb.push(seq: 1, payload: p(1))
    XCTAssertEqual([pop(jb), pop(jb), pop(jb), pop(jb)], ["F0", "F1", "M2", "M2"])
    jb.push(seq: 2, payload: p(2))
    jb.push(seq: 3, payload: p(3))
    XCTAssertEqual([pop(jb), pop(jb)], ["F2", "F3"])
    XCTAssertEqual(jb.snapshot().lateDropped, 0)
  }

  func testCatchUpPrefersSmallestPacket() {
    let jb = VoiceJitterBuffer(targetFrames: 2, catchUpAboveFrames: 4)
    let sizes = [60, 60, 5, 60, 60, 60]
    for s in 0..<6 { jb.push(seq: UInt32(s), payload: [UInt8](repeating: 0, count: sizes[s])) }
    XCTAssertEqual((0..<5).map { _ in pop(jb) }, ["F0", "F1", "F3", "F4", "F5"])
    XCTAssertEqual(jb.snapshot().trimmed, 1)
    XCTAssertEqual(jb.snapshot().concealed, 0)
    jb.push(seq: 2, payload: [UInt8](repeating: 0, count: 5))
    XCTAssertEqual(jb.depth, 0)
  }

  func testStartNowAndReset() {
    let jb = VoiceJitterBuffer(targetFrames: 3)
    jb.push(seq: 20, payload: p(20))
    jb.push(seq: 21, payload: p(21))
    XCTAssertEqual(pop(jb), "W")
    jb.startNow()
    XCTAssertEqual([pop(jb), pop(jb)], ["F20", "F21"])

    let r = VoiceJitterBuffer(targetFrames: 2)
    r.push(seq: 1000, payload: p(0))
    r.push(seq: 1001, payload: p(1))
    XCTAssertEqual(pop(r), "F1000")
    r.reset()
    r.push(seq: 7, payload: p(7))
    r.push(seq: 8, payload: p(8))
    XCTAssertEqual(pop(r), "F7")
    XCTAssertEqual(r.snapshot().lateDropped, 0)
  }
}
