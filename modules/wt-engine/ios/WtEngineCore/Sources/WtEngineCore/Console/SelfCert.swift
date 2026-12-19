// Self-signed TLS certificate for a phone serving the console (Kotlin twin: SelfCert.kt, ADR-053):
// browsers allow the microphone only on a secure origin. X.509 v3, ECDSA P-256 / SHA-256, valid
// for the phone's address and localhost. Kept in the app's private files and made again when the
// address changed or it is about to expire.
import Foundation

#if canImport(CryptoKit)
  import CryptoKit
#else
  import Crypto
#endif

public struct SelfCert {
  private static let dayMs: Int64 = 24 * 3_600 * 1_000
  /// Apple's browsers refuse certificates valid for more than 825 days in all.
  private static let validDays: Int64 = 820
  private static let renewBeforeMs = 30 * dayMs

  /// ANSI X9.63, what SecKeyCreateWithData takes.
  public let keyX963: [UInt8]
  public let certDer: [UInt8]
  let ip: String
  let notAfterMs: Int64

  /// SHA-256 of the certificate, as AA:BB:...
  public var fingerprint: String {
    SHA256.hash(data: certDer).map { String(format: "%02X", $0) }.joined(separator: ":")
  }

  func covers(_ ip: String, nowMs: Int64) -> Bool { self.ip == ip && notAfterMs - nowMs > Self.renewBeforeMs }

  public static func loadOrMake(dir: URL, ip: String, nowMs: Int64) -> SelfCert? {
    let key = dir.appendingPathComponent("console-tls.key")
    let cert = dir.appendingPathComponent("console-tls.crt")
    let about = dir.appendingPathComponent("console-tls.txt")
    if let k = try? Data(contentsOf: key), let c = try? Data(contentsOf: cert),
      let lines = (try? String(contentsOf: about, encoding: .utf8))?.split(separator: "\n"), lines.count == 2,
      let notAfter = Int64(lines[1])
    {
      let saved = SelfCert(keyX963: [UInt8](k), certDer: [UInt8](c), ip: String(lines[0]), notAfterMs: notAfter)
      if saved.covers(ip, nowMs: nowMs) { return saved }
    }
    guard let made = try? make(ip: ip, nowMs: nowMs) else { return nil }
    // It works without being saved; the browser then warns again next time.
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    try? Data(made.keyX963).write(to: key, options: .atomic)
    try? Data(made.certDer).write(to: cert, options: .atomic)
    try? Data("\(ip)\n\(made.notAfterMs)".utf8).write(to: about, options: .atomic)
    return made
  }

  static func make(ip: String, nowMs: Int64) throws -> SelfCert {
    let key = P256.Signing.PrivateKey()
    let notAfter = nowMs + validDays * dayMs
    var serial = (0..<16).map { _ in UInt8.random(in: .min ... .max) }
    serial[0] = serial[0] & 0x7F | 0x01 // positive, and no leading zero
    let algorithm = seq(tlv(0x06, oidEcdsaSha256))
    let name = seq(tlv(0x31, seq(tlv(0x06, oidCommonName), tlv(0x0C, Array("WifiTalkie Phone".utf8)))))
    var names = tlv(0x82, Array("localhost".utf8)) + tlv(0x87, [127, 0, 0, 1])
    if let b = ipv4Bytes(ip), b != [127, 0, 0, 1] { names += tlv(0x87, b) }
    let extensions = tlv(
      0xA3,
      seq(
        seq(tlv(0x06, oidBasicConstraints), tlv(0x04, seq())),
        seq(tlv(0x06, oidExtendedKeyUsage), tlv(0x04, seq(tlv(0x06, oidServerAuth)))),
        seq(tlv(0x06, oidSubjectAltName), tlv(0x04, seq(names)))))
    let tbs = seq(
      tlv(0xA0, tlv(0x02, [2])), tlv(0x02, serial), algorithm, name, seq(time(nowMs - dayMs), time(notAfter)), name,
      [UInt8](key.publicKey.derRepresentation), extensions)
    let signature = try key.signature(for: tbs).derRepresentation
    return SelfCert(
      keyX963: [UInt8](key.x963Representation), certDer: seq(tbs, algorithm, tlv(0x03, [0] + signature)), ip: ip,
      notAfterMs: notAfter)
  }

  private static let oidEcdsaSha256: [UInt8] = [0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x04, 0x03, 0x02]
  private static let oidCommonName: [UInt8] = [0x55, 0x04, 0x03]
  private static let oidSubjectAltName: [UInt8] = [0x55, 0x1D, 0x11]
  private static let oidBasicConstraints: [UInt8] = [0x55, 0x1D, 0x13]
  private static let oidExtendedKeyUsage: [UInt8] = [0x55, 0x1D, 0x25]
  private static let oidServerAuth: [UInt8] = [0x2B, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x01]

  static func ipv4Bytes(_ ip: String) -> [UInt8]? {
    let p = ip.split(separator: ".", omittingEmptySubsequences: false).map { UInt8($0) }
    return p.count == 4 && !p.contains(nil) ? p.compactMap { $0 } : nil
  }

  private static func time(_ ms: Int64) -> [UInt8] {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(secondsFromGMT: 0)!
    let c = calendar.dateComponents(
      [.year, .month, .day, .hour, .minute, .second], from: Date(timeIntervalSince1970: Double(ms) / 1_000))
    func two(_ n: Int?) -> String { String(format: "%02d", n ?? 0) }
    let rest = two(c.month) + two(c.day) + two(c.hour) + two(c.minute) + two(c.second) + "Z"
    let year = c.year ?? 2_000
    // X.509 wants the short form before 2050.
    return year < 2_050 ? tlv(0x17, Array((two(year % 100) + rest).utf8)) : tlv(0x18, Array(("\(year)" + rest).utf8))
  }

  private static func tlv(_ tag: UInt8, _ body: [UInt8]) -> [UInt8] {
    var length: [UInt8] = [UInt8(truncatingIfNeeded: body.count)]
    if body.count >= 0x100 {
      length = [0x82, UInt8(body.count >> 8), UInt8(body.count & 0xFF)]
    } else if body.count >= 0x80 {
      length = [0x81, UInt8(body.count)]
    }
    return [tag] + length + body
  }

  private static func seq(_ parts: [UInt8]...) -> [UInt8] { tlv(0x30, parts.flatMap { $0 }) }
}
