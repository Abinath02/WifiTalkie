// Swift twin of engine/core/protocol/ProtocolHelpers.kt.

public enum ProtocolHelpers {
  private static let hexAlphabet: [Character] = Array("0123456789abcdef")

  /// RFC 1982 serial comparison on u32: true iff `a` is strictly newer than `b`.
  /// False when equal or at the ambiguous half-space (0x80000000).
  public static func isNewer(_ a: UInt32, _ b: UInt32) -> Bool {
    if a == b { return false }
    return (a &- b) < 0x8000_0000
  }

  /// RFC 1982 serial comparison on u16.
  public static func isNewerU16(_ a: UInt16, _ b: UInt16) -> Bool {
    if a == b { return false }
    return (a &- b) < 0x8000
  }

  public static func bytesToHex(_ bytes: [UInt8]) -> String {
    var chars = [Character]()
    chars.reserveCapacity(bytes.count * 2)
    for b in bytes {
      chars.append(hexAlphabet[Int(b >> 4)])
      chars.append(hexAlphabet[Int(b & 0x0F)])
    }
    return String(chars)
  }

  private static func nibble(_ c: UInt8) -> Int {
    switch c {
    case 0x30...0x39: return Int(c) - 0x30
    case 0x61...0x66: return Int(c) - 0x61 + 10
    case 0x41...0x46: return Int(c) - 0x41 + 10
    default: return -1
    }
  }

  /// Parses lower/upper-case hex. Returns nil for odd length or a non-hex character.
  public static func hexToBytes(_ hex: String) -> [UInt8]? {
    let utf8 = Array(hex.utf8)
    if utf8.count % 2 != 0 { return nil }
    var out = [UInt8](repeating: 0, count: utf8.count / 2)
    for i in 0..<out.count {
      let hi = nibble(utf8[i * 2])
      let lo = nibble(utf8[i * 2 + 1])
      if hi < 0 || lo < 0 { return nil }
      out[i] = UInt8((hi << 4) | lo)
    }
    return out
  }

  /// Unsigned bytewise lexicographic comparison: -1, 0 or 1.
  public static func compareBytes(_ a: [UInt8], _ b: [UInt8]) -> Int {
    let n = min(a.count, b.count)
    for i in 0..<n {
      if a[i] < b[i] { return -1 }
      if a[i] > b[i] { return 1 }
    }
    if a.count < b.count { return -1 }
    if a.count > b.count { return 1 }
    return 0
  }

  public static func bytesEqual(_ a: [UInt8], _ b: [UInt8]) -> Bool { a == b }
}

// Big-endian helpers shared by the codecs.
@inline(__always) func writeU16BE(_ out: inout [UInt8], _ offset: Int, _ v: UInt16) {
  out[offset] = UInt8(truncatingIfNeeded: v >> 8)
  out[offset + 1] = UInt8(truncatingIfNeeded: v)
}

@inline(__always) func writeU32BE(_ out: inout [UInt8], _ offset: Int, _ v: UInt32) {
  out[offset] = UInt8(truncatingIfNeeded: v >> 24)
  out[offset + 1] = UInt8(truncatingIfNeeded: v >> 16)
  out[offset + 2] = UInt8(truncatingIfNeeded: v >> 8)
  out[offset + 3] = UInt8(truncatingIfNeeded: v)
}

@inline(__always) func readU16BE(_ b: [UInt8], _ offset: Int) -> UInt16 {
  (UInt16(b[offset]) << 8) | UInt16(b[offset + 1])
}

@inline(__always) func readU32BE(_ b: [UInt8], _ offset: Int) -> UInt32 {
  (UInt32(b[offset]) << 24) | (UInt32(b[offset + 1]) << 16) | (UInt32(b[offset + 2]) << 8)
    | UInt32(b[offset + 3])
}

extension Array where Element == UInt8 {
  /// Best-effort scrub of key material held in this array.
  mutating func zeroize() {
    for i in indices { self[i] = 0 }
  }
}
