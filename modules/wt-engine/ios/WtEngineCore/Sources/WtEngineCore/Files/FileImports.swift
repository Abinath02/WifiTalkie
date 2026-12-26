// Importing picked files and handing stored ones to other apps (Kotlin twin: BlobImporter.kt,
// ADR-044). Answers are bridge payloads. Failures carry a reason code only, never a name or path.
import Foundation

#if canImport(UniformTypeIdentifiers)
  import UniformTypeIdentifiers
#endif

public final class FileImports: @unchecked Sendable {
  public let store: BlobStore
  private let shareDir: URL

  public init(store: BlobStore, shareDir: URL) {
    self.store = store
    self.shareDir = shareDir
  }

  /// The pickers answer `file://` URIs of copies they made for the app.
  public static func fileUrl(_ uri: String) -> URL? {
    if uri.hasPrefix("/") { return URL(fileURLWithPath: uri) }
    guard let url = URL(string: uri), url.isFileURL else { return nil }
    return url
  }

  public func importFile(uri: String) -> JsMap {
    guard let url = Self.fileUrl(uri) else { return JsValue.err("INVALID_PARAMS") }
    guard let size = fileSize(url) else { return JsValue.err("OPEN_FAILED") }
    if size > BlobStore.maxBytesDefault { return JsValue.err("TOO_LARGE") }
    guard let put = store.putFile(at: url) else { return JsValue.err("TOO_LARGE_OR_EMPTY") }
    return [
      "ok": true, "hash": put.hash, "size": put.size, "mime": Self.mime(url.pathExtension),
      "name": url.lastPathComponent.isEmpty ? "file" : url.lastPathComponent,
    ]
  }

  #if canImport(ImageIO)
    public func importImage(uri: String, maxEdge: Int64?, quality: Int64?) -> JsMap {
      guard let url = Self.fileUrl(uri) else { return JsValue.err("INVALID_PARAMS") }
      let edge = Int(min(max(maxEdge ?? 1_600, 16), 8_192))
      let q = Int(min(max(quality ?? 80, 40), 95))
      switch PhotoScaler.jpeg(of: url, maxEdge: edge, quality: q) {
      case .failure(let e): return JsValue.err(e.rawValue)
      case .success(let photo):
        guard let put = store.putBytes(photo.jpeg) else { return JsValue.err("TOO_LARGE") }
        return [
          "ok": true, "hash": put.hash, "size": put.size, "mime": "image/jpeg", "width": photo.width,
          "height": photo.height,
        ]
      }
    }
  #endif

  public func stat(_ hash: String) -> JsMap {
    let st = store.stat(hash)
    let uri = st.state == "complete" ? store.completeFile(hash)?.absoluteString : nil
    return ["state": st.state, "size": st.size, "uri": JsValue.orNull(uri)]
  }

  public func list() -> [JsMap] {
    store.list().map { ["hash": $0.hash, "size": $0.size, "atMs": $0.atMs, "complete": $0.complete] }
  }

  /// Deletes the copy made for the last share.
  public func clearShareCopy() { try? FileManager.default.removeItem(at: shareDir) }

  /// Deletes every stored file and the copy made for the last share (ADR-068).
  public func clear() -> Int {
    clearShareCopy()
    return Set(store.list().map(\.hash)).filter { store.remove($0) }.count
  }

  /// A copy under a readable name, because the stored file is named by its hash. The copy made
  /// for the previous share is removed.
  public func shareCopy(hash: String, name: String) -> URL? {
    guard store.stat(hash).state == "complete", let src = store.completeFile(hash) else { return nil }
    return shareCopy(name: name) {
      try FileManager.default.copyItem(at: src, to: $0)
      return true
    }
  }

  /// The chosen recordings as one Ogg Opus file (ADR-075).
  public func shareRecordings(_ parts: [ExportPart], from recordings: BlackboxStore, name: String) -> URL? {
    shareCopy(name: name) { file in
      guard FileManager.default.createFile(atPath: file.path, contents: nil) else { return false }
      let handle = try FileHandle(forWritingTo: file)
      defer { try? handle.close() }
      return try BurstExport.write(parts, read: recordings.read, to: { try handle.write(contentsOf: Data($0)) })
    }
  }

  private func shareCopy(name: String, _ write: (URL) throws -> Bool) -> URL? {
    clearShareCopy()
    let copy = shareDir.appendingPathComponent(Self.safeName(name))
    do {
      try FileManager.default.createDirectory(at: shareDir, withIntermediateDirectories: true)
      if try write(copy) { return copy }
    } catch {}
    clearShareCopy()
    return nil
  }

  /// The name comes from a teammate, so it must not leave the folder it is put in.
  public static func safeName(_ name: String) -> String {
    let bad = Set("\\/:*?\"<>|".unicodeScalars)
    var out = String.UnicodeScalarView()
    for u in name.unicodeScalars.prefix(80) { out.append(bad.contains(u) || u.value < 0x20 ? "_" : u) }
    let s = String(out).trimmingCharacters(in: .whitespaces)
    return s.isEmpty || s.allSatisfy({ $0 == "." }) ? "file" : s
  }

  static func mime(_ ext: String) -> String {
    #if canImport(UniformTypeIdentifiers)
      if let m = UTType(filenameExtension: ext)?.preferredMIMEType { return m }
    #endif
    return "application/octet-stream"
  }
}

func fileSize(_ url: URL) -> Int64? {
  var isDir: ObjCBool = false
  let fm = FileManager.default
  guard fm.fileExists(atPath: url.path, isDirectory: &isDir), !isDir.boolValue else { return nil }
  return ((try? fm.attributesOfItem(atPath: url.path))?[.size] as? NSNumber)?.int64Value
}
