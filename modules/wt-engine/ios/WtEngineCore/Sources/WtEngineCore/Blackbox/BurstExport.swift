// Swift twin of engine/core/blackbox/BurstExport.kt (ADR-075): recorded bursts one after the other
// in one Ogg Opus file (RFC 7845). The packets go in as recorded, nothing is decoded. Every burst
// is a chapter, and half a second of silence lies between two.
import Foundation

/// A recording for the file; `label` says who spoke and when.
public struct ExportPart: Equatable, Sendable {
  public var id: String
  public var label: String
  public init(id: String, label: String) {
    self.id = id
    self.label = label
  }
}

public enum BurstExport {
  public static let maxParts = 200
  public static let maxLabelChars = 80
  private static let spaceFrames = 25
  /// The tags must fit one Ogg page (65,025 bytes).
  private static let maxTagBytes = 60_000
  private static let vendor = Array("WifiTalkie".utf8)
  /// A 20 ms Opus packet that decodes to silence.
  private static let silence: [UInt8] = [0xF8, 0xFF, 0xFE]

  /// False when none of the recordings could be read. Reads each one twice, never all at once.
  public static func write(
    _ parts: [ExportPart], read: (String) -> [BurstPacket]?, to out: ([UInt8]) throws -> Void
  ) rethrows -> Bool {
    var chapters: [(Int, String)] = []
    var found: [ExportPart] = []
    var at = 0
    for part in parts.prefix(maxParts) {
      let frames = Self.frames(read(part.id) ?? [])
      if frames.isEmpty { continue }
      if !found.isEmpty { at += spaceFrames * OpusConfig.samplesPerFrame48k }
      chapters.append((at, part.label))
      found.append(part)
      at += frames.reduce(0) { $0 + samples(in: $1) }
    }
    if found.isEmpty { return false }
    var ogg = OggPages()
    try out(ogg.header(OpusConfig.opusHead()))
    try out(ogg.header(tags(chapters)))
    for (i, part) in found.enumerated() {
      guard let packets = read(part.id) else { return false }
      let space = i > 0 ? [[UInt8]](repeating: silence, count: spaceFrames) : []
      for f in space + frames(packets) {
        if let page = ogg.packet(f, samples: samples(in: f)) { try out(page) }
      }
    }
    try out(ogg.finish())
    return true
  }

  private static func frames(_ packets: [BurstPacket]) -> [[UInt8]] {
    BurstPlayer.frames(packets).map { p in
      guard let p, samples(in: p) > 0 else { return silence }
      return p
    }
  }

  /// Length at 48 kHz from the first bytes (RFC 6716, 3.1); 0 for a packet no decoder takes.
  static func samples(in packet: [UInt8]) -> Int {
    guard let toc = packet.first else { return 0 }
    let config = Int(toc >> 3)
    let frame =
      config < 12 ? [480, 960, 1920, 2880][config & 3] : config < 16 ? [480, 960][config & 1] : [120, 240, 480, 960][config & 3]
    let count: Int
    switch toc & 3 {
    case 0: count = 1
    case 3: count = packet.count < 2 ? 0 : Int(packet[1] & 0x3F)
    default: count = 2
    }
    return frame * count <= 5760 ? frame * count : 0
  }

  private static func tags(_ chapters: [(Int, String)]) -> [UInt8] {
    var body: [UInt8] = []
    var count = 0
    for (i, (samples, label)) in chapters.enumerated() {
      let ms = samples / 48
      let key = "CHAPTER" + pad(i + 1, 3)
      let time = "\(pad(ms / 3_600_000, 2)):\(pad(ms / 60_000 % 60, 2)):\(pad(ms / 1000 % 60, 2)).\(pad(ms % 1000, 3))"
      let pair = ["\(key)=\(time)", "\(key)NAME=\(clean(label))"].map { Array($0.utf8) }
      if body.count + pair.reduce(0, { $0 + $1.count + 4 }) <= maxTagBytes {
        for c in pair { body += le(UInt64(c.count), 4) + c }
        count += 2
      }
    }
    return Array("OpusTags".utf8) + le(UInt64(vendor.count), 4) + vendor + le(UInt64(count), 4) + body
  }

  private static func pad(_ v: Int, _ n: Int) -> String {
    let s = String(v)
    return String(repeating: "0", count: max(0, n - s.count)) + s
  }

  /// One line. Counts Unicode scalars, like the Kotlin twin.
  private static func clean(_ label: String) -> String {
    var out = String.UnicodeScalarView()
    for u in label.unicodeScalars.prefix(maxLabelChars) { out.append(u.value < 0x20 ? " " : u) }
    return String(out)
  }

  fileprivate static func le(_ v: UInt64, _ n: Int) -> [UInt8] {
    (0..<n).map { UInt8(truncatingIfNeeded: v >> (8 * UInt64($0))) }
  }

  fileprivate static let crcTable: [UInt32] = (0..<256).map { i in
    (0..<8).reduce(UInt32(i) << 24) { r, _ in r & 0x8000_0000 != 0 ? (r << 1) ^ 0x04c1_1db7 : r << 1 }
  }
}

/// Ogg framing (RFC 3533) of one stream whose packets never span pages.
private struct OggPages {
  private static let first: UInt8 = 2
  private static let last: UInt8 = 4
  /// One second.
  private static let packetsPerPage = 50
  /// Only has to differ between streams that share a file.
  private static let serial: UInt64 = 0x5754_4242

  private var lacing: [UInt8] = []
  private var body: [UInt8] = []
  private var packets = 0
  private var granule: UInt64 = 0
  private var page: UInt64 = 0

  /// Header packets stand alone on their page.
  mutating func header(_ packet: [UInt8]) -> [UInt8] {
    add(packet)
    return flush(page == 0 ? Self.first : 0)
  }

  /// A page when one got full.
  mutating func packet(_ packet: [UInt8], samples: Int) -> [UInt8]? {
    // Before adding, so the last page always holds something and can carry the end mark.
    let full = packets == Self.packetsPerPage || lacing.count + packet.count / 255 + 1 > 255
    let done = full ? flush(0) : nil
    add(packet)
    granule += UInt64(samples)
    return done
  }

  mutating func finish() -> [UInt8] { flush(Self.last) }

  private mutating func add(_ packet: [UInt8]) {
    lacing += [UInt8](repeating: 255, count: packet.count / 255) + [UInt8(packet.count % 255)]
    body += packet
    packets += 1
  }

  private mutating func flush(_ flags: UInt8) -> [UInt8] {
    var b = Array("OggS".utf8) + [0, flags]
    b += BurstExport.le(granule, 8)
    b += BurstExport.le(Self.serial, 4)
    b += BurstExport.le(page, 4)
    b += [0, 0, 0, 0, UInt8(lacing.count)]
    b += lacing
    b += body
    var crc: UInt32 = 0
    for x in b { crc = (crc << 8) ^ BurstExport.crcTable[Int((crc >> 24) ^ UInt32(x))] }
    b.replaceSubrange(22..<26, with: BurstExport.le(UInt64(crc), 4))
    page += 1
    packets = 0
    lacing.removeAll(keepingCapacity: true)
    body.removeAll(keepingCapacity: true)
    return b
  }
}
