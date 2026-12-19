// Imported offline map files (Kotlin twin: MapFiles.kt, ADR-046), named `<id>_<name>.<ext>`.
// A file is copied in, then recognised; anything else is removed again.
import Foundation

public final class MapFiles: @unchecked Sendable {
  /// A whole country in vector tiles fits; the phone's storage is the real limit.
  public static let maxBytesDefault: Int64 = 2 * 1024 * 1024 * 1024
  /// Reads the `metadata` table of an SQLite file that has tiles; nil when it has none.
  public typealias MbtilesReader = (URL) -> [String: String]?

  private let dir: URL
  private let maxBytes: Int64
  private let readMbtiles: MbtilesReader
  private let wallMs: () -> Int64
  private let lock = NSLock()
  private let fm = FileManager.default

  public init(
    dir: URL, maxBytes: Int64 = MapFiles.maxBytesDefault, readMbtiles: @escaping MbtilesReader,
    wallMs: @escaping () -> Int64
  ) {
    self.dir = dir
    self.maxBytes = maxBytes
    self.readMbtiles = readMbtiles
    self.wallMs = wallMs
  }

  private struct Entry {
    var id: String
    var name: String
    var url: URL
  }

  public func importFile(uri: String) -> JsMap {
    guard let src = FileImports.fileUrl(uri) else { return JsValue.err("INVALID_PARAMS") }
    guard let size = fileSize(src) else { return JsValue.err("OPEN_FAILED") }
    if size > maxBytes { return JsValue.err("TOO_LARGE") }
    lock.lock()
    defer { lock.unlock() }
    guard (try? fm.createDirectory(at: dir, withIntermediateDirectories: true)) != nil else {
      return JsValue.err("NO_STORAGE")
    }
    var stamp = wallMs()
    let taken = Set(entries().map(\.id))
    while taken.contains(String(stamp)) { stamp += 1 }
    let id = String(stamp)
    let tmp = dir.appendingPathComponent("\(id).part")
    defer { try? fm.removeItem(at: tmp) }
    guard (try? fm.copyItem(at: src, to: tmp)) != nil else { return JsValue.err("NO_STORAGE") }
    guard let info = probe(tmp) else { return JsValue.err("UNSUPPORTED") }
    let name = Self.cleanName(src.deletingPathExtension().lastPathComponent)
    let target = dir.appendingPathComponent("\(id)_\(name).\(info.kind)")
    guard (try? fm.moveItem(at: tmp, to: target)) != nil else { return JsValue.err("NO_STORAGE") }
    return ["ok": true, "file": Self.map(Entry(id: id, name: name, url: target), info)]
  }

  /// Newest first. Files that cannot be read any more are skipped, not deleted.
  public func list() -> [JsMap] {
    lock.lock()
    defer { lock.unlock() }
    return entries().sorted { $0.url.lastPathComponent > $1.url.lastPathComponent }
      .compactMap { e in probe(e.url).map { Self.map(e, $0) } }
  }

  public func delete(_ id: String) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return entries().filter { $0.id == id && (try? fm.removeItem(at: $0.url)) != nil }.count > 0
  }

  private func entries() -> [Entry] {
    ((try? fm.contentsOfDirectory(atPath: dir.path)) ?? []).compactMap { file in
      guard let dot = file.lastIndex(of: "."), ["mbtiles", "pmtiles"].contains(String(file[file.index(after: dot)...])),
        let bar = file[..<dot].firstIndex(of: "_")
      else { return nil }
      let id = file[..<bar]
      guard (1...15).contains(id.count), id.utf8.allSatisfy({ (0x30...0x39).contains($0) }) else { return nil }
      return Entry(
        id: String(id), name: String(file[file.index(after: bar)..<dot]), url: dir.appendingPathComponent(file))
    }
  }

  static func cleanName(_ name: String) -> String {
    let ok = name.unicodeScalars.map { u -> Character in
      let keep = u.isASCII && (CharacterSet.alphanumerics.contains(u) || "._-".unicodeScalars.contains(u))
      return keep ? Character(u) : " "
    }
    let s = String(String(ok).split(separator: " ").joined(separator: " ").prefix(40))
    return s.isEmpty ? "map" : s
  }

  private func probe(_ url: URL) -> MapFileInfo? {
    guard let h = try? FileHandle(forReadingFrom: url) else { return nil }
    defer { try? h.close() }
    guard let d = try? h.read(upToCount: MapFileProbe.pmtilesHeaderBytes), !d.isEmpty else { return nil }
    let head = [UInt8](d)
    if MapFileProbe.isSqlite(head) { return readMbtiles(url).flatMap(MapFileProbe.fromMbtilesMetadata) }
    return MapFileProbe.probePmtiles(head)
  }

  private static func map(_ e: Entry, _ info: MapFileInfo) -> JsMap {
    [
      "id": e.id, "name": e.name, "kind": info.kind, "format": info.format, "path": e.url.path,
      "minZoom": info.minZoom, "maxZoom": info.maxZoom, "bounds": JsValue.orNull(info.bounds),
      "bytes": fileSize(e.url) ?? 0,
    ]
  }
}

/// Map choices (ADR-046). Plain values, no secrets.
public enum MapPrefs {
  private static let shareKey = "wt.map.share"
  private static let baseKey = "wt.map.base"

  public static func map(_ s: SettingsStore) -> JsMap {
    ["shareLocation": s.int(shareKey) == 1, "baseMap": s.string(baseKey) ?? "online"]
  }

  public static func set(_ s: SettingsStore, shareLocation: Bool?, baseMap: String?) {
    if let shareLocation { s.setInt(shareKey, shareLocation ? 1 : 0) }
    if let baseMap { s.setString(baseKey, String(baseMap.prefix(32))) }
  }
}
