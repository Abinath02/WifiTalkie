// Swift twin of engine/core/files/BlobStore.kt (ADR-044): content-addressed file store.
// A complete file is named by the SHA-256 of its bytes; a download in progress is `<hash>.part`
// and becomes `<hash>` only if its content hashes to that name. Names are checked against a
// strict pattern, so a request never reaches a path outside `dir`.
import Foundation

#if canImport(CryptoKit)
  import CryptoKit
#else
  import Crypto
#endif

public final class BlobStore: @unchecked Sendable {
  public static let maxBytesDefault: Int64 = 10 * 1024 * 1024

  public struct Stat: Equatable, Sendable {
    public var state: String
    public var size: Int64
  }

  public struct Put: Equatable, Sendable {
    public var hash: String
    public var size: Int64
  }

  /// `atMs`: when it came to this phone. Not `complete`: a download that is not finished.
  public struct Item: Equatable, Sendable {
    public var hash: String
    public var size: Int64
    public var atMs: Int64
    public var complete: Bool
  }

  private let dir: URL
  private let maxBytes: Int64
  private let lock = NSLock()
  private let fm = FileManager.default

  public init(dir: URL, maxBytes: Int64 = BlobStore.maxBytesDefault) {
    self.dir = dir
    self.maxBytes = maxBytes
    try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
  }

  public func isHash(_ h: String) -> Bool { DiscoveryCodec.isLowercaseHex(h, 64) }

  public func completeFile(_ hash: String) -> URL? { isHash(hash) ? dir.appendingPathComponent(hash) : nil }

  private func partFile(_ hash: String) -> URL { dir.appendingPathComponent(hash + ".part") }

  private func size(_ u: URL) -> Int64? {
    var isDir: ObjCBool = false
    guard fm.fileExists(atPath: u.path, isDirectory: &isDir), !isDir.boolValue,
      let n = (try? fm.attributesOfItem(atPath: u.path))?[.size] as? NSNumber
    else { return nil }
    return n.int64Value
  }

  public func stat(_ hash: String) -> Stat {
    lock.lock()
    defer { lock.unlock() }
    guard isHash(hash) else { return Stat(state: "missing", size: 0) }
    if let n = size(dir.appendingPathComponent(hash)) { return Stat(state: "complete", size: n) }
    if let n = size(partFile(hash)) { return Stat(state: "partial", size: n) }
    return Stat(state: "missing", size: 0)
  }

  public func read(_ hash: String, offset: Int64, length: Int) -> [UInt8]? {
    lock.lock()
    defer { lock.unlock() }
    guard let f = completeFile(hash), let total = size(f), offset >= 0, length > 0, offset < total,
      let h = try? FileHandle(forReadingFrom: f)
    else { return nil }
    defer { try? h.close() }
    let n = Int(min(Int64(length), total - offset))
    guard (try? h.seek(toOffset: UInt64(offset))) != nil, let d = try? h.read(upToCount: n), d.count == n else { return nil }
    return [UInt8](d)
  }

  /// Everything stored here (ADR-068).
  public func list() -> [Item] {
    lock.lock()
    defer { lock.unlock() }
    let names = (try? fm.contentsOfDirectory(atPath: dir.path)) ?? []
    return names.compactMap { name in
      let part = name.hasSuffix(".part")
      let hash = part ? String(name.dropLast(5)) : name
      let f = dir.appendingPathComponent(name)
      guard isHash(hash), let n = size(f) else { return nil }
      let at = (try? fm.attributesOfItem(atPath: f.path))?[.modificationDate] as? Date
      return Item(hash: hash, size: n, atMs: Int64((at?.timeIntervalSince1970 ?? 0) * 1000), complete: !part)
    }
  }

  /// Deletes a file and its unfinished download. False when there was nothing or it stayed.
  public func remove(_ hash: String) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard isHash(hash) else { return false }
    let part = (try? fm.removeItem(at: partFile(hash))) != nil
    return (try? fm.removeItem(at: dir.appendingPathComponent(hash))) != nil || part
  }

  /// Starts (or restarts) a download of `size` bytes.
  public func begin(_ hash: String, size total: Int64) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard isHash(hash), total > 0, total <= maxBytes else { return false }
    if size(dir.appendingPathComponent(hash)) != nil { return true }
    let p = partFile(hash)
    if size(p) == nil && !fm.createFile(atPath: p.path, contents: nil) { return false }
    guard let h = try? FileHandle(forWritingTo: p) else { return false }
    defer { try? h.close() }
    return (try? h.truncate(atOffset: UInt64(total))) != nil
  }

  public func write(_ hash: String, offset: Int64, bytes: [UInt8]) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard isHash(hash) else { return false }
    let p = partFile(hash)
    guard let total = size(p), offset >= 0, offset <= total - Int64(bytes.count), let h = try? FileHandle(forWritingTo: p)
    else { return false }
    defer { try? h.close() }
    do {
      try h.seek(toOffset: UInt64(offset))
      try h.write(contentsOf: Data(bytes))
      return true
    } catch {
      return false
    }
  }

  /// Accepts the download only if its content hashes to `hash`; a mismatch deletes it.
  public func finish(_ hash: String) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard isHash(hash) else { return false }
    let done = dir.appendingPathComponent(hash)
    let p = partFile(hash)
    if size(done) != nil {
      try? fm.removeItem(at: p)
      return true
    }
    guard size(p) != nil, let actual = try? Self.sha256Hex(fileAt: p) else { return false }
    if actual != hash {
      try? fm.removeItem(at: p)
      return false
    }
    return (try? fm.moveItem(at: p, to: done)) != nil
  }

  /// Stores bytes (up to the size limit); nil when empty or too big.
  public func putBytes(_ bytes: [UInt8]) -> Put? {
    if bytes.isEmpty || Int64(bytes.count) > maxBytes { return nil }
    let hash = ProtocolHelpers.bytesToHex(Array(SHA256.hash(data: bytes)))
    lock.lock()
    defer { lock.unlock() }
    let done = dir.appendingPathComponent(hash)
    if size(done) == nil {
      do { try Data(bytes).write(to: done, options: .atomic) } catch { return nil }
    } else {
      // Sent again: it counts as new, so that a clean-up does not take it at once.
      try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: done.path)
    }
    return Put(hash: hash, size: Int64(bytes.count))
  }

  /// Stores a file by copying it in (up to the size limit); nil when empty, too big or unreadable.
  public func putFile(at src: URL) -> Put? {
    guard let n = size(src), n > 0, n <= maxBytes, let d = try? Data(contentsOf: src) else { return nil }
    return putBytes([UInt8](d))
  }

  public static func sha256Hex(fileAt url: URL) throws -> String {
    let h = try FileHandle(forReadingFrom: url)
    defer { try? h.close() }
    var hasher = SHA256()
    while let chunk = try h.read(upToCount: 64 * 1024), !chunk.isEmpty { hasher.update(data: chunk) }
    return ProtocolHelpers.bytesToHex(Array(hasher.finalize()))
  }
}
