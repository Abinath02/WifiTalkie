import XCTest

@testable import WtEngineCore

final class PacketCryptoTests: XCTestCase {
  func testCryptoJsonPacketAeadVoiceAndFloor() throws {
    let a = try Vectors.load("crypto.json").obj("packetAead")
    let roomKey = hex(a["roomKeyHex"])
    let shortId = hex(a["senderShortIdHex"])
    let h = CommonHeader(flags: 0, senderShortId: shortId, roomId: a.u32("roomId"), keyEpoch: a.u8("keyEpoch"), sessionId: a.u32("sessionId"))
    let keyring = RoomKeyring()
    keyring.setKey(roomId: h.roomId, keyEpoch: h.keyEpoch, key: roomKey)

    let v = a.obj("voice")
    XCTAssertEqual(
      toHex(PacketCrypto.buildPacketSubkeyInfo(type: 1, roomId: h.roomId, keyEpoch: h.keyEpoch, senderShortId: shortId, sessionId: h.sessionId)),
      v.str("infoHex"))
    XCTAssertEqual(
      toHex(PacketCrypto.derivePacketSubkey(roomKey: roomKey, type: 1, roomId: h.roomId, keyEpoch: h.keyEpoch, senderShortId: shortId, sessionId: h.sessionId)),
      v.str("subkeyHex"))
    XCTAssertEqual(toHex(PacketCrypto.buildPacketNonce(v.u32("seq"))), v.str("nonceHex"))
    let voice = VoicePacket(header: h, seq: v.u32("seq"), timestamp: v.u32("timestamp"), codec: v.u8("codec"), payload: hex(v["plaintextHex"]))
    let wire = try PacketCrypto.sealPacket(.voice(voice), roomKey: roomKey)
    XCTAssertEqual(toHex(wire), v.str("wireHex"))
    guard case .success(let opened) = PacketCrypto.openPacket(wire, keyring: keyring) else { return XCTFail("voice open") }
    guard case .voice(let ov) = opened.packet else { return XCTFail("not voice") }
    XCTAssertEqual(ov.payload, voice.payload)
    XCTAssertTrue(opened.secure)

    let f = a.obj("floor")
    let floor = FloorPacket(header: h, action: f.u8("action"), priority: f.u8("priority"), floorSeq: f.u16("floorSeq"), seq: f.u32("seq"))
    let fwire = try PacketCrypto.sealPacket(.floor(floor), roomKey: roomKey, subkeyCache: SubkeyCache())
    XCTAssertEqual(toHex(fwire), f.str("wireHex"))
    guard case .success(let fo) = PacketCrypto.openPacket(fwire, keyring: keyring) else { return XCTFail("floor open") }
    guard case .floor(let of) = fo.packet else { return XCTFail("not floor") }
    XCTAssertEqual(of.floorSeq, floor.floorSeq)
  }

  func testEnvelopeRandomSealedAndNegative() throws {
    let root = try Vectors.load("envelope_random.json")
    let sealed = root.arr("sealed")
    XCTAssertEqual(sealed.count, 300)
    let cache = SubkeyCache()
    for c in sealed {
      let id = c.int("id")
      let roomKey = hex(c["roomKeyHex"])
      let h = CommonHeader(flags: 0, senderShortId: hex(c["senderShortIdHex"]), roomId: c.u32("roomId"), keyEpoch: c.u8("keyEpoch"), sessionId: c.u32("sessionId"))
      let packet: ProtocolPacket
      if c.str("type") == "VOICE" {
        packet = .voice(VoicePacket(header: h, seq: c.u32("seq"), timestamp: c.u32("timestamp"), codec: c.u8("codec"), payload: hex(c["plaintextHex"])))
      } else {
        packet = .floor(FloorPacket(header: h, action: c.u8("action"), priority: c.u8("priority"), floorSeq: c.u16("floorSeq"), seq: c.u32("seq")))
      }
      XCTAssertEqual(
        toHex(PacketCrypto.derivePacketSubkey(roomKey: roomKey, type: packet.type, roomId: h.roomId, keyEpoch: h.keyEpoch, senderShortId: h.senderShortId, sessionId: h.sessionId)),
        c.str("subkeyHex"), "subkey \(id)")
      let wire = try PacketCrypto.sealPacket(packet, roomKey: roomKey, subkeyCache: id % 2 == 0 ? cache : nil)
      XCTAssertEqual(toHex(wire), c.str("wireHex"), "wire \(id)")
      let keyring = RoomKeyring()
      keyring.setKey(roomId: h.roomId, keyEpoch: h.keyEpoch, key: roomKey)
      guard case .success = PacketCrypto.openPacket(wire, keyring: keyring, options: OpenPacketOptions(subkeyCache: cache)) else {
        return XCTFail("open \(id)")
      }
    }

    let negative = root.arr("negative")
    XCTAssertEqual(negative.count, 100)
    for n in negative {
      let keyring = RoomKeyring()
      keyring.setKey(roomId: n.u32("roomId"), keyEpoch: n.u8("keyEpoch"), key: hex(n["roomKeyHex"]))
      let res = PacketCrypto.openPacket(hex(n["wireHex"]), keyring: keyring)
      XCTAssertEqual(res, .failure(OpenPacketErrorReason(rawValue: n.str("expectReason"))!), "negative \(n.int("id")) \(n.str("kind"))")
    }
  }

  func testPlaintextGateAndReplayAfterAuth() throws {
    let key = [UInt8](repeating: 7, count: 32)
    let h = CommonHeader(flags: 0, senderShortId: [UInt8](repeating: 0x81, count: 8), roomId: 3, keyEpoch: 1, sessionId: 9)
    let plain = try ProtocolCodec.encodeFloor(FloorPacket(header: h, action: 1, priority: 0, floorSeq: 1, seq: 1))
    let keyring = RoomKeyring()
    XCTAssertEqual(PacketCrypto.openPacket(plain, keyring: keyring), .failure(.PLAINTEXT_REJECTED))
    let replay = ReplayWindowTable()
    let opts = OpenPacketOptions(allowPlaintext: true, replayTable: replay)
    if case .failure(let r) = PacketCrypto.openPacket(plain, keyring: keyring, options: opts) { XCTFail("\(r)") }
    XCTAssertEqual(PacketCrypto.openPacket(plain, keyring: keyring, options: opts), .failure(.REPLAY_DUPLICATE))

    let wire = try PacketCrypto.sealPacket(.voice(VoicePacket(header: h, seq: 5, timestamp: 0, codec: 1, payload: [1, 2, 3])), roomKey: key)
    XCTAssertEqual(PacketCrypto.openPacket(wire, keyring: keyring, options: opts), .failure(.UNKNOWN_KEY))
    keyring.setKey(roomId: 3, keyEpoch: 1, key: key)
    var bad = wire
    bad[bad.count - 1] ^= 1
    XCTAssertEqual(PacketCrypto.openPacket(bad, keyring: keyring, options: opts), .failure(.AUTH_FAILED))
    // The forged copy must not have burned seq 5 in the replay window.
    if case .failure(let r) = PacketCrypto.openPacket(wire, keyring: keyring, options: opts) { XCTFail("\(r)") }
    XCTAssertEqual(PacketCrypto.openPacket(wire, keyring: keyring, options: opts), .failure(.REPLAY_DUPLICATE))
  }

  func testReplayWindowWrapAndAge() {
    let w = ReplayWindow()
    XCTAssertNil(w.currentMaxSeq)
    XCTAssertNoThrow(try w.accept(0xFFFF_FFFE).get())
    XCTAssertNoThrow(try w.accept(1).get()) // wraps forward
    XCTAssertNoThrow(try w.accept(0xFFFF_FFFF).get()) // inside window, unseen
    XCTAssertThrowsError(try w.accept(0xFFFF_FFFF).get())
    XCTAssertNoThrow(try w.accept(200).get())
    XCTAssertEqual(w.check(100).failureReason, .REPLAY_TOO_OLD)
    XCTAssertEqual(w.check(200).failureReason, .REPLAY_DUPLICATE)
    XCTAssertEqual(w.currentMaxSeq, 200)
  }

  func testRoomKeyringKeepsCurrentAndPrevious() {
    let k = RoomKeyring()
    var evicted: [String] = []
    k.onEvict { r, e in evicted.append("\(r):\(e)") }
    k.setKey(roomId: 1, keyEpoch: 255, key: [UInt8](repeating: 1, count: 32))
    k.setKey(roomId: 1, keyEpoch: 0, key: [UInt8](repeating: 2, count: 32)) // 0 is newer than 255
    XCTAssertEqual(k.listEpochs(roomId: 1), [0, 255])
    k.setKey(roomId: 1, keyEpoch: 1, key: [UInt8](repeating: 3, count: 32))
    XCTAssertEqual(k.listEpochs(roomId: 1), [1, 0])
    XCTAssertEqual(evicted, ["1:255"])
    XCTAssertNil(k.getKey(roomId: 1, keyEpoch: 255))
    XCTAssertEqual(k.getKey(roomId: 1, keyEpoch: 0), [UInt8](repeating: 2, count: 32))
    XCTAssertTrue(k.removeKey(roomId: 1, keyEpoch: 1))
    XCTAssertEqual(k.getCurrent(roomId: 1)?.keyEpoch, 0)
    XCTAssertTrue(k.removeRoom(roomId: 1))
    XCTAssertEqual(k.listRoomIds(), [])
  }

  func testHkdfRfc5869Case1() {
    // RFC 5869 A.1
    let ikm = [UInt8](repeating: 0x0b, count: 22)
    let salt = ProtocolHelpers.hexToBytes("000102030405060708090a0b0c")!
    let info = ProtocolHelpers.hexToBytes("f0f1f2f3f4f5f6f7f8f9")!
    XCTAssertEqual(
      toHex(Hkdf.deriveKey(ikm: ikm, salt: salt, info: info, length: 42)),
      "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865")
  }
}

extension Result {
  var failureReason: Failure? {
    if case .failure(let f) = self { return f }
    return nil
  }
}
