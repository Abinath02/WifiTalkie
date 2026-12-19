import XCTest

@testable import WtEngineCore

final class ProtocolCodecTests: XCTestCase {
  private func header(_ h: [String: Any]) -> CommonHeader {
    CommonHeader(
      flags: h.u8("flags"), senderShortId: hex(h["senderShortIdHex"]), roomId: h.u32("roomId"),
      keyEpoch: h.u8("keyEpoch"), sessionId: h.u32("sessionId"))
  }

  private func packet(_ p: [String: Any]) -> ProtocolPacket {
    let h = header(p.obj("header"))
    let tag: [UInt8]? = p["tagHex"] == nil ? nil : hex(p["tagHex"])
    let secure = (p["secure"] as? Bool) ?? false
    if p.str("type") == "VOICE" {
      return .voice(
        VoicePacket(
          header: h, seq: p.u32("seq"), timestamp: p.u32("timestamp"), codec: p.u8("codec"),
          payload: hex(p["payloadHex"]), secure: secure, tag: tag))
    }
    return .floor(
      FloorPacket(
        header: h, action: p.u8("action"), priority: p.u8("priority"), floorSeq: p.u16("floorSeq"),
        seq: p.u32("seq"), secure: secure, tag: tag))
  }

  func testPacketsJsonValidEncodeAndDecode() throws {
    let root = try Vectors.load("packets.json")
    let valid = root.arr("valid")
    XCTAssertFalse(valid.isEmpty)
    for v in valid {
      let name = v.str("name")
      let expected = packet(v.obj("packet"))
      let wire = hex(v["hex"])
      XCTAssertEqual(toHex(try ProtocolCodec.encode(expected)), v.str("hex"), name)
      switch ProtocolCodec.decode(wire) {
      case .success(let got):
        XCTAssertEqual(got, expected, name)
      case .failure(let r):
        XCTFail("\(name): \(r)")
      }
    }
  }

  func testPacketsJsonMalformedRejectedWithExactReason() throws {
    let root = try Vectors.load("packets.json")
    let malformed = root.arr("malformed")
    XCTAssertFalse(malformed.isEmpty)
    for m in malformed {
      let raw = m.str("hex").isEmpty ? [] : hex(m["hex"])
      XCTAssertEqual(ProtocolCodec.decode(raw), .failure(DecodeErrorReason(rawValue: m.str("expectReason"))!), m.str("name"))
    }
  }

  func testSerialComparisonsAndHex() {
    XCTAssertTrue(ProtocolHelpers.isNewer(1, 0))
    XCTAssertTrue(ProtocolHelpers.isNewer(0, 0xFFFF_FFFF))
    XCTAssertFalse(ProtocolHelpers.isNewer(0x8000_0000, 0))
    XCTAssertFalse(ProtocolHelpers.isNewer(5, 5))
    XCTAssertTrue(ProtocolHelpers.isNewerU16(0, 65535))
    XCTAssertFalse(ProtocolHelpers.isNewerU16(65535, 0))
    XCTAssertEqual(ProtocolHelpers.hexToBytes("00Ff7a"), [0, 255, 0x7a])
    XCTAssertNil(ProtocolHelpers.hexToBytes("abc"))
    XCTAssertNil(ProtocolHelpers.hexToBytes("zz"))
    XCTAssertEqual(ProtocolHelpers.compareBytes([0x7f], [0x80]), -1)
    XCTAssertEqual(ProtocolHelpers.compareBytes([1, 2], [1]), 1)
  }

  func testEncoderRefusesBadInput() {
    let h = CommonHeader(flags: 0x02, senderShortId: [UInt8](repeating: 1, count: 8), roomId: 1, keyEpoch: 0, sessionId: 1)
    XCTAssertThrowsError(
      try ProtocolCodec.encodeFloor(FloorPacket(header: h, action: 1, priority: 0, floorSeq: 1, seq: 1)))
    var ok = h
    ok.flags = 0
    XCTAssertThrowsError(
      try ProtocolCodec.encodeFloor(FloorPacket(header: ok, action: 9, priority: 0, floorSeq: 1, seq: 1)))
    XCTAssertThrowsError(
      try ProtocolCodec.encodeVoice(
        VoicePacket(header: ok, seq: 1, timestamp: 0, codec: 1, payload: [UInt8](repeating: 0, count: 1169))))
    XCTAssertThrowsError(
      try ProtocolCodec.encodeVoice(VoicePacket(header: ok, seq: 1, timestamp: 0, codec: 1, payload: [], secure: true)))
  }
}
