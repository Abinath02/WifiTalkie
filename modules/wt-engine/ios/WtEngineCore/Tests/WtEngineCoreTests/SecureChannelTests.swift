import XCTest

@testable import WtEngineCore

final class SecureChannelTests: XCTestCase {
  private func pattern(_ len: Int, _ seed: Int) -> [UInt8] {
    (0..<len).map { UInt8(truncatingIfNeeded: seed + $0 * 31) }
  }

  func testSessionJsonRecordsAndMalformed() throws {
    let root = try Vectors.load("session.json")
    let hs = root.obj("handshake")
    let kI2R = hex(hs["kI2RHex"])
    let kR2I = hex(hs["kR2IHex"])
    let initiator = SecureChannel(sendKey: kI2R, recvKey: kR2I)
    let responder = SecureChannel(sendKey: kR2I, recvKey: kI2R)
    let records = root.obj("records")

    let single = records.obj("singleFragment")
    let msg = hex(single["messageHex"])
    let frames = try initiator.seal(msg).get()
    XCTAssertEqual(frames.map(toHex), [single.str("frameHex")])
    XCTAssertEqual(responder.open(frames[0]), .opened(msg))

    let two = records.obj("twoFragment")
    let twoMsg = hex(two["messageHex"])
    let twoFrames = try initiator.seal(twoMsg).get()
    XCTAssertEqual(twoFrames.map(toHex), two.arr("frames").map { $0.str("frameHex") })
    XCTAssertEqual(responder.open(twoFrames[0]), .pending)
    XCTAssertEqual(responder.open(twoFrames[1]), .opened(twoMsg))
    XCTAssertEqual(initiator.sendCounter, 3)
    XCTAssertEqual(responder.recvCounter, 3)

    let malformed = root.arr("malformed")
    XCTAssertEqual(malformed.count, 4)
    for m in malformed {
      XCTAssertEqual(
        SessionFrames.decodeSessionFrame(hex(m["frameHex"])),
        .failure(SessionFrameErrorReason(rawValue: m.str("expectReason"))!), m.str("name"))
    }
  }

  func testEnvelopeRandomRecords() throws {
    let records = try Vectors.load("envelope_random.json").arr("records")
    XCTAssertEqual(records.count, 40)
    let dummy = [UInt8](repeating: 0, count: 32)
    for c in records {
      let id = c.int("id")
      let key = hex(c["sendKeyHex"])
      let counter = c.u32("initialCounter")
      let message: [UInt8]
      if c["messageHex"] != nil {
        message = c.str("messageHex").isEmpty ? [] : hex(c["messageHex"])
      } else {
        message = pattern(c.int("messageLen"), c.int("messageSeed"))
        XCTAssertEqual(toHex(Hkdf.sha256(message)), c.str("messageSha256Hex"), "msg sha \(id)")
      }
      let sender = SecureChannel(sendKey: key, recvKey: dummy, initialSendCounter: counter)
      let receiver = SecureChannel(sendKey: dummy, recvKey: key, initialRecvCounter: counter)
      let frames = try sender.seal(message).get()
      XCTAssertEqual(frames.count, c.int("frameCount"), "count \(id)")
      if let expect = c["framesHex"] as? [String] {
        XCTAssertEqual(frames.map(toHex), expect, "frames \(id)")
      } else {
        XCTAssertEqual(toHex(Hkdf.sha256(frames.flatMap { $0 })), c.str("framesSha256Hex"), "frames sha \(id)")
      }
      var delivered: [UInt8]?
      for (i, f) in frames.enumerated() {
        let r = receiver.open(f)
        if i < frames.count - 1 {
          XCTAssertEqual(r, .pending, "pending \(id)")
        } else if case .opened(let m) = r {
          delivered = m
        }
      }
      XCTAssertEqual(delivered, message, "roundtrip \(id)")
    }
  }

  func testAnyFlipReorderOrDuplicateClosesTheChannel() throws {
    let k1 = (0..<32).map { UInt8(0x10 + $0) }
    let k2 = (0..<32).map { UInt8(0x50 + $0) }
    let frame = try SecureChannel(sendKey: k1, recvKey: k2).seal(Array("hello-record".utf8)).get()[0]
    for i in frame.indices {
      var bad = frame
      bad[i] ^= 1
      let r = SecureChannel(sendKey: k2, recvKey: k1)
      guard case .fatal = r.open(bad) else { return XCTFail("byte \(i) not fatal") }
      XCTAssertTrue(r.isClosed)
      XCTAssertEqual(r.open(frame), .fatal(.CHANNEL_CLOSED))
    }

    let s = SecureChannel(sendKey: k1, recvKey: k2)
    let r = SecureChannel(sendKey: k2, recvKey: k1)
    let f0 = try s.seal([1]).get()[0]
    let f1 = try s.seal([2]).get()[0]
    XCTAssertEqual(r.open(f1), .fatal(.DECRYPT_FAILED))
    XCTAssertEqual(r.open(f0), .fatal(.CHANNEL_CLOSED))

    let s2 = SecureChannel(sendKey: k1, recvKey: k2)
    let r2 = SecureChannel(sendKey: k2, recvKey: k1)
    let d = try s2.seal([9]).get()[0]
    XCTAssertEqual(r2.open(d), .opened([9]))
    XCTAssertEqual(r2.open(d), .fatal(.DECRYPT_FAILED))
  }

  func testLimits() {
    let k = [UInt8](repeating: 1, count: 32)
    let c = SecureChannel(sendKey: k, recvKey: k)
    XCTAssertEqual(c.seal([UInt8](repeating: 0, count: 65_537)).failureReason, .MESSAGE_TOO_LARGE)
    XCTAssertFalse(c.isClosed)
    XCTAssertEqual(try c.seal([UInt8](repeating: 0, count: 65_536)).get().count, 4)
    let near = SecureChannel(sendKey: k, recvKey: k, initialSendCounter: 0xFFFF_FFEF)
    XCTAssertEqual(near.seal([UInt8](repeating: 0, count: 20_000)).failureReason, .COUNTER_LIMIT)
    XCTAssertTrue(near.isClosed)
  }
}
