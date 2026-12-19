// Swift twin of engine/core/map/MapFileProbe.kt (ADR-046): recognises offline map files. Pure.

public struct MapFileInfo: Equatable, Sendable {
  public var kind: String // "mbtiles" | "pmtiles"
  public var format: String // "pbf" | "png" | "jpg" | "webp"
  public var minZoom: Int
  public var maxZoom: Int
  /// west, south, east, north; nil when unknown.
  public var bounds: [Double]?
}

public enum MapFileProbe {
  public static let pmtilesHeaderBytes = 127
  private static let pmtilesMagic: [UInt8] = Array("PMTiles".utf8)
  private static let sqliteMagic: [UInt8] = Array("SQLite format 3".utf8) + [0]

  public static func isSqlite(_ head: [UInt8]) -> Bool {
    head.count >= sqliteMagic.count && Array(head[0..<sqliteMagic.count]) == sqliteMagic
  }

  /// PMTiles v3 header, or nil when it is not one we can show.
  public static func probePmtiles(_ head: [UInt8]) -> MapFileInfo? {
    if head.count < pmtilesHeaderBytes { return nil }
    if Array(head[0..<7]) != pmtilesMagic || head[7] != 3 { return nil }
    let format: String
    switch head[99] {
    case 1: format = "pbf"
    case 2: format = "png"
    case 3: format = "jpg"
    case 4: format = "webp"
    default: return nil
    }
    let minZoom = Int(head[100])
    let maxZoom = Int(head[101])
    if minZoom > maxZoom || maxZoom > 30 { return nil }
    func i32le(_ o: Int) -> Double {
      let u = UInt32(head[o]) | UInt32(head[o + 1]) << 8 | UInt32(head[o + 2]) << 16 | UInt32(head[o + 3]) << 24
      return Double(Int32(bitPattern: u)) / 1e7
    }
    let b = [i32le(102), i32le(106), i32le(110), i32le(114)]
    return MapFileInfo(kind: "pmtiles", format: format, minZoom: minZoom, maxZoom: maxZoom, bounds: validBounds(b) ? b : nil)
  }

  /// MBTiles metadata table (name -> value), or nil when unusable.
  public static func fromMbtilesMetadata(_ meta: [String: String]) -> MapFileInfo? {
    let format: String
    switch meta["format"]?.lowercased() {
    case "pbf", "mvt": format = "pbf"
    case "png": format = "png"
    case "jpg", "jpeg": format = "jpg"
    case "webp": format = "webp"
    case nil: format = "png" // MBTiles 1.0 files without a format are raster PNG
    default: return nil
    }
    let minZoom = meta["minzoom"].flatMap { Int(trim($0)) } ?? 0
    let maxZoom = meta["maxzoom"].flatMap { Int(trim($0)) } ?? 14
    if minZoom < 0 || minZoom > maxZoom || maxZoom > 30 { return nil }
    var bounds: [Double]?
    if let raw = meta["bounds"] {
      let parts = raw.split(separator: ",", omittingEmptySubsequences: false).compactMap { Double(trim(String($0))) }
      if parts.count == 4 && validBounds(parts) { bounds = parts }
    }
    return MapFileInfo(kind: "mbtiles", format: format, minZoom: minZoom, maxZoom: maxZoom, bounds: bounds)
  }

  private static func trim(_ s: String) -> String {
    var sub = Substring(s)
    while let f = sub.first, f.isWhitespace { sub.removeFirst() }
    while let l = sub.last, l.isWhitespace { sub.removeLast() }
    return String(sub)
  }

  private static func validBounds(_ b: [Double]) -> Bool {
    b.count == 4 && (-180...180).contains(b[0]) && (-180...180).contains(b[2]) && (-90...90).contains(b[1])
      && (-90...90).contains(b[3]) && b[1] < b[3]
  }
}
