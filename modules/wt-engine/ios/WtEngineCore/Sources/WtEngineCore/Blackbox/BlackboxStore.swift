// Swift twin of engine/core/blackbox/BlackboxStore.kt (ADR-045): one file per talk burst with the
// Opus packets exactly as sent or received. Same on-disk format, big-endian:
//   header (44 B): "WTBB" | version(1) | dir(1) | 0(2) | roomId(8) | startWallMs(8) |
//                  talkerShortId(8) | durationMs(u32) | packets(u32) | 0(4)
//   records: seq(u32) | offsetMs(u32) | len(u16) | Opus packet
// durationMs/packets are written when the burst ends; a burst cut short keeps 0 and `list`
// counts its records. Retention runs after every finished burst. Thread-safe.
import Foundation

public enum BurstDirection: Int, Equatable, Sendable {
  case TX = 0
  case RX = 1
}

public struct BurstInfo: Equatable, Sendable {
  public var id: String
  public var direction: BurstDirection
  public var roomId: Int64
  public var talkerShortIdHex: String
  public var startWallMs: Int64
  public var durationMs: Int64
  public var packets: Int
  public var bytes: Int64
}

public struct BurstPacket: Equatable, Sendable {
  public var seq: UInt32
  public var offsetMs: UInt32
  public var payload: [UInt8]
}

public final class BlackboxStore: @unchecked Sendable {
  public static let maxTotalBytesDefault: Int64 = 64 * 1024 * 1024
  public static let maxAgeMsDefault: Int64 = 7 * 24 * 60 * 60 * 1000
  /// 10 minutes of 20 ms frames: a stuck floor never fills the disk with one burst.
  public static let maxBurstPacketsDefault = 30_000
  public static let headerBytes = 44
  public static let shortIdBytes = 8
  public static let maxPacketBytes = 1500
  private static let version: UInt8 = 1
  private static let ext = ".wtbb"
  private static let magic: [UInt8] = Array("WTBB".utf8)
  private static let frameMs: Int64 = 20

  /// `^[0-9]{1,15}_[01]_[0-9]{1,6}$`
  public static func isId(_ id: String) -> Bool {
    let parts = id.split(separator: "_", omittingEmptySubsequences: false)
    guard parts.count == 3 else { return false }
    func digits(_ s: Substring, _ lo: Int, _ hi: Int) -> Bool {
      (lo...hi).contains(s.count) && s.utf8.allSatisfy { (0x30...0x39).contains($0) }
    }
    return digits(parts[0], 1, 15) && (parts[1] == "0" || parts[1] == "1") && digits(parts[2], 1, 6)
  }

  private final class OpenBurst {
    let file: URL
    let handle: FileHandle
    let startWallMs: Int64
    var buffer: [UInt8] = []
    var packets = 0
    var lastOffsetMs: Int64 = 0
    init(_ f: URL, _ h: FileHandle, _ s: Int64) {
      file = f
      handle = h
      startWallMs = s
    }
    func flush() throws {
      if buffer.isEmpty { return }
      try handle.write(contentsOf: Data(buffer))
      buffer.removeAll(keepingCapacity: true)
    }
  }

  private struct Key: Hashable {
    let dir: BurstDirection
    let room: Int64
  }

  private let dir: URL
  private let maxTotalBytes: Int64
  private let maxAgeMs: Int64
  private let maxBurstPackets: Int
  private let lock = NSRecursiveLock()
  private let fm = FileManager.default
  private var open: [Key: OpenBurst] = [:]
  private var counter = 0

  public init(
    dir: URL, maxTotalBytes: Int64 = BlackboxStore.maxTotalBytesDefault, maxAgeMs: Int64 = BlackboxStore.maxAgeMsDefault,
    maxBurstPackets: Int = BlackboxStore.maxBurstPacketsDefault
  ) {
    self.dir = dir
    self.maxTotalBytes = maxTotalBytes
    self.maxAgeMs = maxAgeMs
    self.maxBurstPackets = maxBurstPackets
  }

  private func locked<T>(_ body: () -> T) -> T {
    lock.lock()
    defer { lock.unlock() }
    return body()
  }

  public func isOpen(_ d: BurstDirection, roomId: Int64) -> Bool { locked { open[Key(dir: d, room: roomId)] != nil } }

  /// Starts a burst; an open burst for the same direction and room is finished first.
  @discardableResult
  public func begin(_ d: BurstDirection, roomId: Int64, talkerShortId: [UInt8], wallMs: Int64) -> Bool {
    locked {
      end(d, roomId: roomId, wallMs: wallMs)
      if talkerShortId.count != Self.shortIdBytes { return false }
      if (try? fm.createDirectory(at: dir, withIntermediateDirectories: true)) == nil { return false }
      counter = (counter + 1) % 1_000_000
      let file = dir.appendingPathComponent("\(max(wallMs, 0))_\(d.rawValue)_\(counter)\(Self.ext)")
      var header = Self.magic + [Self.version, UInt8(d.rawValue), 0, 0]
      header += be64(roomId) + be64(wallMs) + talkerShortId + [UInt8](repeating: 0, count: 12)
      guard fm.createFile(atPath: file.path, contents: Data(header)), let h = try? FileHandle(forWritingTo: file) else {
        return false
      }
      _ = try? h.seekToEnd()
      open[Key(dir: d, room: roomId)] = OpenBurst(file, h, wallMs)
      return true
    }
  }

  /// Appends one packet to the open burst; ignored when none is open or the burst is full.
  @discardableResult
  public func packet(_ d: BurstDirection, roomId: Int64, seq: UInt32, wallMs: Int64, payload: [UInt8]) -> Bool {
    locked {
      guard let o = open[Key(dir: d, room: roomId)] else { return false }
      if payload.isEmpty || payload.count > Self.maxPacketBytes || o.packets >= maxBurstPackets { return false }
      let offset = min(max(wallMs - o.startWallMs, 0), 0xFFFF_FFFF)
      var rec = [UInt8](repeating: 0, count: 10)
      writeU32BE(&rec, 0, seq)
      writeU32BE(&rec, 4, UInt32(offset))
      writeU16BE(&rec, 8, UInt16(payload.count))
      o.buffer += rec + payload
      if o.buffer.count >= 16 * 1024 {
        do { try o.flush() } catch { return false }
      }
      o.packets += 1
      o.lastOffsetMs = offset
      return true
    }
  }

  /// Finishes a burst: writes its length, drops it if empty, then applies retention.
  public func end(_ d: BurstDirection, roomId: Int64, wallMs: Int64) {
    locked {
      guard let o = open.removeValue(forKey: Key(dir: d, room: roomId)) else { return }
      try? o.flush()
      if o.packets == 0 {
        try? o.handle.close()
        try? fm.removeItem(at: o.file)
        return
      }
      let duration = min(max(max(o.lastOffsetMs + Self.frameMs, wallMs - o.startWallMs), 0), 0xFFFF_FFFF)
      var tail = [UInt8](repeating: 0, count: 8)
      writeU32BE(&tail, 0, UInt32(duration))
      writeU32BE(&tail, 4, UInt32(o.packets))
      _ = try? o.handle.seek(toOffset: 32)
      try? o.handle.write(contentsOf: Data(tail))
      try? o.handle.close()
      prune(nowWallMs: wallMs)
    }
  }

  public func endAll(wallMs: Int64) {
    locked {
      for k in Array(open.keys) { end(k.dir, roomId: k.room, wallMs: wallMs) }
    }
  }

  private func files() -> [URL] {
    let names = (try? fm.contentsOfDirectory(atPath: dir.path)) ?? []
    return names.filter { $0.hasSuffix(Self.ext) && Self.isId(String($0.dropLast(Self.ext.count))) }
      .map { dir.appendingPathComponent($0) }
  }

  private func openFiles() -> Set<String> { Set(open.values.map { $0.file.lastPathComponent }) }

  private func fileSize(_ u: URL) -> Int64 {
    ((try? fm.attributesOfItem(atPath: u.path))?[.size] as? NSNumber)?.int64Value ?? 0
  }

  /// Newest first. Files that are not blackbox bursts are skipped.
  public func list() -> [BurstInfo] {
    locked {
      let busy = openFiles()
      return files().filter { !busy.contains($0.lastPathComponent) }.compactMap(readInfo).sorted { $0.startWallMs > $1.startWallMs }
    }
  }

  public func totalBytes() -> Int64 { locked { files().reduce(0) { $0 + fileSize($1) } } }

  private func readInfo(_ f: URL) -> BurstInfo? {
    guard let d = try? Data(contentsOf: f) else { return nil }
    let b = [UInt8](d)
    if b.count < Self.headerBytes || Array(b[0..<4]) != Self.magic || b[4] != Self.version { return nil }
    guard let direction = BurstDirection(rawValue: Int(b[5])) else { return nil }
    let roomId = be64read(b, 8)
    let start = be64read(b, 16)
    let sid = Array(b[24..<32])
    var duration = Int64(readU32BE(b, 32))
    var packets = Int(readU32BE(b, 36))
    if packets == 0 {
      // Cut short: count what was written.
      var pos = Self.headerBytes
      var last: Int64 = 0
      while pos + 10 <= b.count {
        let len = Int(readU16BE(b, pos + 8))
        if pos + 10 + len > b.count { break }
        last = Int64(readU32BE(b, pos + 4))
        packets += 1
        pos += 10 + len
      }
      duration = packets > 0 ? last + Self.frameMs : 0
    }
    if packets <= 0 { return nil }
    return BurstInfo(
      id: String(f.lastPathComponent.dropLast(Self.ext.count)), direction: direction, roomId: roomId,
      talkerShortIdHex: ProtocolHelpers.bytesToHex(sid), startWallMs: start, durationMs: duration, packets: packets,
      bytes: Int64(b.count))
  }

  /// Packets in sequence order, duplicates removed; nil for an unknown or bad id.
  public func read(_ id: String) -> [BurstPacket]? {
    locked {
      guard Self.isId(id) else { return nil }
      let f = dir.appendingPathComponent(id + Self.ext)
      if openFiles().contains(f.lastPathComponent) { return nil }
      guard readInfo(f) != nil, let d = try? Data(contentsOf: f) else { return nil }
      let b = [UInt8](d)
      var out: [UInt32: BurstPacket] = [:]
      var pos = Self.headerBytes
      while pos + 10 <= b.count {
        let len = Int(readU16BE(b, pos + 8))
        if len == 0 || len > Self.maxPacketBytes || pos + 10 + len > b.count { break }
        let seq = readU32BE(b, pos)
        if out[seq] == nil {
          out[seq] = BurstPacket(seq: seq, offsetMs: readU32BE(b, pos + 4), payload: Array(b[(pos + 10)..<(pos + 10 + len)]))
        }
        pos += 10 + len
      }
      return out.values.sorted { $0.seq < $1.seq }
    }
  }

  public func delete(_ id: String) -> Bool {
    locked {
      guard Self.isId(id) else { return false }
      let f = dir.appendingPathComponent(id + Self.ext)
      if openFiles().contains(f.lastPathComponent) { return false }
      return (try? fm.removeItem(at: f)) != nil
    }
  }

  /// Deletes every finished burst; open ones keep recording.
  public func deleteAll() -> Int {
    locked {
      let busy = openFiles()
      return files().filter { !busy.contains($0.lastPathComponent) }.filter { (try? fm.removeItem(at: $0)) != nil }.count
    }
  }

  /// Oldest first: drops files past the age limit, then until the total fits.
  public func prune(nowWallMs: Int64) {
    locked {
      let busy = openFiles()
      let all = files()
      let finished = all.filter { !busy.contains($0.lastPathComponent) }.sorted { startOf($0) < startOf($1) }
      var total = all.reduce(0) { $0 + fileSize($1) }
      for f in finished {
        let old = nowWallMs - startOf(f) > maxAgeMs
        if !old && total <= maxTotalBytes { break }
        let len = fileSize(f)
        if (try? fm.removeItem(at: f)) != nil { total -= len }
      }
    }
  }

  private func startOf(_ f: URL) -> Int64 {
    Int64(f.lastPathComponent.split(separator: "_").first ?? "") ?? 0
  }

  private func be64(_ v: Int64) -> [UInt8] {
    let u = UInt64(bitPattern: v)
    return (0..<8).map { UInt8(truncatingIfNeeded: u >> (56 - 8 * UInt64($0))) }
  }

  private func be64read(_ b: [UInt8], _ o: Int) -> Int64 {
    var u: UInt64 = 0
    for i in 0..<8 { u = u << 8 | UInt64(b[o + i]) }
    return Int64(bitPattern: u)
  }
}
