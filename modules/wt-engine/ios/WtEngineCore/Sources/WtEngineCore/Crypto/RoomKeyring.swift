// Swift twin of engine/core/crypto/RoomKeyring.kt.
import Foundation

public struct RoomEpochEntry: Equatable, Sendable {
  public var keyEpoch: UInt8
  public var key: [UInt8]
}

/// Thread-safe (roomId, keyEpoch) -> 32-byte RoomKey map keeping the current and previous
/// epoch per room for zero-drop rotation. Scrubs its own copies on removal (best effort).
public final class RoomKeyring: @unchecked Sendable {
  public static let roomKeySize = 32

  /// 8-bit serial comparison: true iff `a` is strictly newer than `b` (forward half 1..127).
  public static func isNewerEpoch(_ a: UInt8, _ b: UInt8) -> Bool {
    if a == b { return false }
    return (a &- b) < 0x80
  }

  private struct Slots {
    var current: RoomEpochEntry
    var previous: RoomEpochEntry?
  }

  private let lock = NSLock()
  private var rooms: [UInt32: Slots] = [:]
  private var listeners: [UUID: (UInt32, UInt8) -> Void] = [:]

  public init() {}

  /// Called with (roomId, keyEpoch) whenever a key is replaced or removed. Returns an unsubscribe.
  @discardableResult
  public func onEvict(_ listener: @escaping (UInt32, UInt8) -> Void) -> () -> Void {
    let id = UUID()
    lock.lock()
    listeners[id] = listener
    lock.unlock()
    return { [weak self] in
      guard let self else { return }
      self.lock.lock()
      self.listeners.removeValue(forKey: id)
      self.lock.unlock()
    }
  }

  private func notify(_ evictions: [(UInt32, UInt8)]) {
    if evictions.isEmpty { return }
    lock.lock()
    let ls = Array(listeners.values)
    lock.unlock()
    for (room, epoch) in evictions {
      for l in ls { l(room, epoch) }
    }
  }

  public func setKey(roomId: UInt32, keyEpoch: UInt8, key: [UInt8]) {
    precondition(key.count == Self.roomKeySize, "RoomKey must be \(Self.roomKeySize) bytes")
    var entry = RoomEpochEntry(keyEpoch: keyEpoch, key: key)
    var evictions: [(UInt32, UInt8)] = []
    lock.lock()
    if var slots = rooms[roomId] {
      if slots.current.keyEpoch == keyEpoch {
        slots.current.key.zeroize()
        slots.current = entry
        evictions.append((roomId, keyEpoch))
      } else if Self.isNewerEpoch(keyEpoch, slots.current.keyEpoch) {
        if var evicted = slots.previous {
          evicted.key.zeroize()
          evictions.append((roomId, evicted.keyEpoch))
        }
        slots.previous = slots.current
        slots.current = entry
      } else if var prev = slots.previous {
        if prev.keyEpoch == keyEpoch {
          prev.key.zeroize()
          slots.previous = entry
          evictions.append((roomId, keyEpoch))
        } else if Self.isNewerEpoch(keyEpoch, prev.keyEpoch) {
          prev.key.zeroize()
          slots.previous = entry
          evictions.append((roomId, prev.keyEpoch))
        } else {
          entry.key.zeroize() // older than both slots
        }
      } else {
        slots.previous = entry
      }
      rooms[roomId] = slots
    } else {
      rooms[roomId] = Slots(current: entry, previous: nil)
    }
    lock.unlock()
    notify(evictions)
  }

  @discardableResult
  public func removeKey(roomId: UInt32, keyEpoch: UInt8) -> Bool {
    var evictions: [(UInt32, UInt8)] = []
    lock.lock()
    var removed = false
    if var slots = rooms[roomId] {
      if slots.current.keyEpoch == keyEpoch {
        slots.current.key.zeroize()
        evictions.append((roomId, keyEpoch))
        if let prev = slots.previous {
          slots.current = prev
          slots.previous = nil
          rooms[roomId] = slots
        } else {
          rooms.removeValue(forKey: roomId)
        }
        removed = true
      } else if var prev = slots.previous, prev.keyEpoch == keyEpoch {
        prev.key.zeroize()
        slots.previous = nil
        rooms[roomId] = slots
        evictions.append((roomId, keyEpoch))
        removed = true
      }
    }
    lock.unlock()
    notify(evictions)
    return removed
  }

  @discardableResult
  public func removeRoom(roomId: UInt32) -> Bool {
    var evictions: [(UInt32, UInt8)] = []
    lock.lock()
    let slots = rooms.removeValue(forKey: roomId)
    if let s = slots {
      evictions.append((roomId, s.current.keyEpoch))
      if let p = s.previous { evictions.append((roomId, p.keyEpoch)) }
    }
    lock.unlock()
    notify(evictions)
    return slots != nil
  }

  public func clear() {
    var evictions: [(UInt32, UInt8)] = []
    lock.lock()
    for (room, s) in rooms.sorted(by: { $0.key < $1.key }) {
      evictions.append((room, s.current.keyEpoch))
      if let p = s.previous { evictions.append((room, p.keyEpoch)) }
    }
    rooms.removeAll()
    lock.unlock()
    notify(evictions)
  }

  /// Returns a copy of the key; callers should zeroize it when done.
  public func getKey(roomId: UInt32, keyEpoch: UInt8) -> [UInt8]? {
    lock.lock()
    defer { lock.unlock() }
    guard let s = rooms[roomId] else { return nil }
    if s.current.keyEpoch == keyEpoch { return s.current.key }
    if let p = s.previous, p.keyEpoch == keyEpoch { return p.key }
    return nil
  }

  public func getCurrent(roomId: UInt32) -> RoomEpochEntry? {
    lock.lock()
    defer { lock.unlock() }
    return rooms[roomId]?.current
  }

  public func listEpochs(roomId: UInt32) -> [UInt8] {
    lock.lock()
    defer { lock.unlock() }
    guard let s = rooms[roomId] else { return [] }
    if let p = s.previous { return [s.current.keyEpoch, p.keyEpoch] }
    return [s.current.keyEpoch]
  }

  public func listRoomIds() -> [UInt32] {
    lock.lock()
    defer { lock.unlock() }
    return rooms.keys.sorted()
  }
}
