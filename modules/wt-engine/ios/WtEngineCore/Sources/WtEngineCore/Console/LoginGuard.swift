// Swift twin of engine/core/console/LoginGuard.kt (ADR-051/053): console PIN guess limits.
// Per address: 5 wrong PINs a minute blocks it for the minute. Whole phone: every 10th wrong PIN
// (not loopback) locks everyone but loopback, 1 min doubling to 1 h. Memory only.
import Foundation

public final class LoginGuard: @unchecked Sendable {
  public static let addressWindowMs: Int64 = 60_000
  public static let addressMaxFails = 5
  public static let globalStep = 10
  public static let globalFirstLockMs: Int64 = 60_000
  public static let globalMaxLockMs: Int64 = 60 * 60_000
  private static let addressForgetMs: Int64 = 10 * 60_000
  private static let maxAddresses = 4096

  public static func isLoopback(_ a: String?) -> Bool {
    guard let a else { return false }
    return a == "::1" || a == "0:0:0:0:0:0:0:1" || a.hasPrefix("127.") || a.hasPrefix("::ffff:127.")
  }

  /// Loopback, private LAN, link-local, CGNAT (100.64/10) or IPv6 ULA / link-local.
  public static func isLocalAddress(_ a: String?) -> Bool {
    guard let a else { return false }
    if isLoopback(a) { return true }
    let v4 = a.hasPrefix("::ffff:") ? String(a.dropFirst(7)) : a
    let p = v4.split(separator: ".", omittingEmptySubsequences: false)
    if p.count == 4 {
      let n = p.map { Int($0) ?? -1 }
      if n.allSatisfy({ (0...255).contains($0) }) {
        return n[0] == 10 || (n[0] == 172 && (16...31).contains(n[1])) || (n[0] == 192 && n[1] == 168)
          || (n[0] == 169 && n[1] == 254) || (n[0] == 100 && (64...127).contains(n[1]))
      }
    }
    let lower = Array(a.lowercased().utf8)
    func isHex(_ c: UInt8) -> Bool { (0x30...0x39).contains(c) || (0x61...0x66).contains(c) }
    if lower.count >= 5 && lower[4] == 0x3A && lower[0] == 0x66 {
      if (lower[1] == 0x63 || lower[1] == 0x64) && isHex(lower[2]) && isHex(lower[3]) { return true } // fc00::/7
      if lower[1] == 0x65 && [0x38, 0x39, 0x61, 0x62].contains(lower[2]) && isHex(lower[3]) { return true } // fe80::/10
    }
    return false
  }

  public enum Verdict: Equatable, Sendable {
    case ok
    case blocked(scope: String, retryAfterMs: Int64)
  }

  public struct FailResult: Equatable, Sendable {
    public var totalFails: Int
    public var lockedForMs: Int64?
  }

  private let now: () -> Int64
  private let lock = NSLock()
  private var perAddress: [String: [Int64]] = [:]
  private var order: [String] = []
  private var totalFails = 0
  private var lockedUntil: Int64 = 0

  public init(now: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }) {
    self.now = now
  }

  public func check(_ address: String?) -> Verdict {
    lock.lock()
    defer { lock.unlock() }
    let t = now()
    let r = recent(address ?? "?", t)
    if r.count >= Self.addressMaxFails { return .blocked(scope: "address", retryAfterMs: r[0] + Self.addressWindowMs - t) }
    if !Self.isLoopback(address) && t < lockedUntil { return .blocked(scope: "hub", retryAfterMs: lockedUntil - t) }
    return .ok
  }

  public func fail(_ address: String?) -> FailResult {
    lock.lock()
    defer { lock.unlock() }
    let t = now()
    let key = address ?? "?"
    if perAddress[key] == nil { order.append(key) }
    perAddress[key] = recent(key, t) + [t]
    prune(t)
    if Self.isLoopback(address) { return FailResult(totalFails: totalFails, lockedForMs: nil) }
    totalFails += 1
    if totalFails % Self.globalStep != 0 { return FailResult(totalFails: totalFails, lockedForMs: nil) }
    let k = totalFails / Self.globalStep - 1
    let ms = min(Self.globalFirstLockMs << Int64(min(k, 30)), Self.globalMaxLockMs)
    lockedUntil = t + ms
    return FailResult(totalFails: totalFails, lockedForMs: ms)
  }

  private func recent(_ key: String, _ t: Int64) -> [Int64] {
    (perAddress[key] ?? []).filter { t - $0 < Self.addressWindowMs }
  }

  private func prune(_ t: Int64) {
    if perAddress.count <= Self.maxAddresses { return }
    order.removeAll { k in
      let stale = t - (perAddress[k]?.last ?? 0) > Self.addressForgetMs
      if stale { perAddress.removeValue(forKey: k) }
      return stale
    }
    while perAddress.count > Self.maxAddresses / 2, let first = order.first {
      order.removeFirst()
      perAddress.removeValue(forKey: first)
    }
  }
}
