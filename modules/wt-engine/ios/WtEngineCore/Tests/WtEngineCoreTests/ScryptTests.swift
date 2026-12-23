import XCTest

@testable import WtEngineCore

/// Vectors from RFC 7914 section 12, and one computed with Node.js (OpenSSL).
final class ScryptTests: XCTestCase {
  private func hex(_ b: [UInt8]?) -> String {
    (b ?? []).map { ("0" + String($0, radix: 16)).suffix(2) }.joined()
  }

  func testRfc7914Vectors() {
    XCTAssertEqual(
      hex(
        Scrypt.derive(
          password: Array("password".utf8), salt: Array("NaCl".utf8), log2N: 10, r: 8, p: 16,
          length: 64)),
      "fdbabe1c9d3472007856e7190d01e9fe7c6ad7cbc8237830e77376634b373162"
        + "2eaf30d92e22a3886ff109279d9830dac727afb94a83ee6d8360cbdfa2cc0640")
    XCTAssertEqual(
      hex(
        Scrypt.derive(
          password: Array("pleaseletmein".utf8), salt: Array("SodiumChloride".utf8), log2N: 14,
          r: 8, p: 1, length: 64)),
      "7023bdcb3afd7348461c06cd81fd38ebfda8fbba904f8e3ea9b543f6545da1f2"
        + "d5432955613f0fcf62d49705242a9af9e61e85dc0d651e40dfcf017b45575887")
  }

  func testLoginParameters() {
    XCTAssertEqual(
      hex(
        Scrypt.derive(
          password: Array("tiger-4821-பாஸ்".utf8), salt: Array(0..<16), log2N: 15, r: 8, p: 1,
          length: 32)),
      "b4a65d2109733aa88581e809612822e1388e1969fc0075329dcb7a4cccc84495")
  }

  func testBridgeCall() {
    // JS numbers arrive as Double.
    let good: JsMap = [
      "passwordHex": hex(Array("tiger-4821-பாஸ்".utf8)), "saltHex": hex(Array(0..<16)),
      "log2N": 15.0, "r": 8.0, "p": 1.0,
    ]
    XCTAssertEqual(
      Scrypt.derivePasswordKey(JsArgs(good)),
      "b4a65d2109733aa88581e809612822e1388e1969fc0075329dcb7a4cccc84495")
    for (key, bad) in [("passwordHex", "xy"), ("saltHex", 5), ("log2N", Double.nan), ("r", 1e300), ("p", "1")]
      as [(String, Any)]
    {
      var args = good
      args[key] = bad
      XCTAssertNil(Scrypt.derivePasswordKey(JsArgs(args)), key)
    }
    XCTAssertNil(Scrypt.derivePasswordKey(JsArgs(nil)))
  }

  func testRefusesParametersOutOfRange() {
    let p = [UInt8](repeating: 0, count: 8)
    for (n, r, q, len) in [
      (0, 8, 1, 32), (18, 8, 1, 32), (17, 16, 1, 32), (15, 0, 1, 32), (15, 8, 0, 32), (15, 8, 1, 0),
    ] {
      XCTAssertNil(Scrypt.derive(password: p, salt: p, log2N: n, r: r, p: q, length: len))
    }
  }
}
