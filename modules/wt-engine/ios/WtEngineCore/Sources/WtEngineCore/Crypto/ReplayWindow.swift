// Swift twin of engine/core/crypto/ReplayWindow.kt.
import Foundation

public enum ReplayRejectReason: String, Error, Equatable, Sendable {
  case REPLAY_DUPLICATE
  case REPLAY_TOO_OLD
}

/// Thread-safe 64-entry sliding replay window on u32 sequence numbers (RFC 1982 wrap).
/// Bit k stands for sequence maxSeq - k.
public final class ReplayWindow: @unchecked Sendable {
  public static let size: UInt32 = 64

  private let lock = NSLock()
  private var initialized = false
  private var maxSeq: UInt32 = 0
  private var mask: UInt64 = 0

  public init() {}

  public var currentMaxSeq: UInt32? {
    lock.lock()
    defer { lock.unlock() }
    return initialized ? maxSeq : nil
  }

  public func check(_ seq: UInt32) -> Result<Void, ReplayRejectReason> {
    lock.lock()
    defer { lock.unlock() }
    return checkLocked(seq)
  }

  /// Checks and records `seq`. Call ONLY after AEAD authentication succeeded.
  public func accept(_ seq: UInt32) -> Result<Void, ReplayRejectReason> {
    lock.lock()
    defer { lock.unlock() }
    if case .failure(let r) = checkLocked(seq) { return .failure(r) }
    if !initialized {
      initialized = true
      maxSeq = seq
      mask = 1
      return .success(())
    }
    if ProtocolHelpers.isNewer(seq, maxSeq) {
      let delta = seq &- maxSeq
      mask = delta >= Self.size ? 1 : (mask << UInt64(delta)) | 1
      maxSeq = seq
      return .success(())
    }
    let age = maxSeq &- seq
    mask |= (1 as UInt64) << UInt64(age)
    return .success(())
  }

  private func checkLocked(_ s: UInt32) -> Result<Void, ReplayRejectReason> {
    if !initialized { return .success(()) }
    if s == maxSeq { return .failure(.REPLAY_DUPLICATE) }
    if ProtocolHelpers.isNewer(s, maxSeq) { return .success(()) }
    let age = maxSeq &- s
    if age >= Self.size { return .failure(.REPLAY_TOO_OLD) }
    if (mask >> UInt64(age)) & 1 != 0 { return .failure(.REPLAY_DUPLICATE) }
    return .success(())
  }
}

/// Thread-safe bounded (senderShortId, sessionId, type) -> ReplayWindow table, FIFO eviction.
public final class ReplayWindowTable: @unchecked Sendable {
  private let lock = NSLock()
  private let maxEntries: Int
  private var windows: [String: ReplayWindow] = [:]
  private var order: [String] = []

  public init(maxEntries: Int = 1024) {
    self.maxEntries = maxEntries
  }

  private func key(_ shortId: [UInt8], _ sessionId: UInt32, _ type: UInt8) -> String {
    "\(ProtocolHelpers.bytesToHex(shortId)):\(sessionId):\(type)"
  }

  public func getOrCreate(senderShortId: [UInt8], sessionId: UInt32, type: UInt8) -> ReplayWindow {
    lock.lock()
    defer { lock.unlock() }
    let k = key(senderShortId, sessionId, type)
    if let w = windows[k] { return w }
    if windows.count >= maxEntries, let oldest = order.first {
      order.removeFirst()
      windows.removeValue(forKey: oldest)
    }
    let w = ReplayWindow()
    windows[k] = w
    order.append(k)
    return w
  }

  public func get(senderShortId: [UInt8], sessionId: UInt32, type: UInt8) -> ReplayWindow? {
    lock.lock()
    defer { lock.unlock() }
    return windows[key(senderShortId, sessionId, type)]
  }

  public var count: Int {
    lock.lock()
    defer { lock.unlock() }
    return windows.count
  }

  public func clear() {
    lock.lock()
    defer { lock.unlock() }
    windows.removeAll()
    order.removeAll()
  }
}
