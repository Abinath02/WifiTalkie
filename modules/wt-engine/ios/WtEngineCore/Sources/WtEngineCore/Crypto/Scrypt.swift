// Swift twin of engine/core/crypto/Scrypt.kt: scrypt (RFC 7914). Never log its inputs.

public enum Scrypt {
  public static let minLog2N = 1
  public static let maxLog2N = 17

  /// The bridge call: hex in, 32 bytes as hex out. Nil when an argument is missing or not allowed.
  public static func derivePasswordKey(_ args: JsArgs) -> String? {
    guard let password = args.string("passwordHex").flatMap(ProtocolHelpers.hexToBytes),
      let salt = args.string("saltHex").flatMap(ProtocolHelpers.hexToBytes),
      let log2N = args.int("log2N").flatMap({ Int(exactly: $0) }),
      let r = args.int("r").flatMap({ Int(exactly: $0) }),
      let p = args.int("p").flatMap({ Int(exactly: $0) })
    else { return nil }
    return derive(password: password, salt: salt, log2N: log2N, r: r, p: p, length: 32)
      .map(ProtocolHelpers.bytesToHex)
  }

  /// Nil when a parameter is out of range or asks for more than 128 MB.
  public static func derive(
    password: [UInt8], salt: [UInt8], log2N: Int, r: Int, p: Int, length: Int
  ) -> [UInt8]? {
    guard (minLog2N...maxLog2N).contains(log2N), (1...16).contains(r), (1...16).contains(p),
      (1...64).contains(length)
    else { return nil }
    let n = 1 << log2N
    guard 128 * r * n <= 128 * 1024 * 1024 else { return nil }

    let words = 32 * r
    var blocks = pbkdf2OneRound(password: password, salt: salt, length: p * 128 * r)
    var x = [UInt32](repeating: 0, count: words)
    var y = [UInt32](repeating: 0, count: words)
    var v = [UInt32](repeating: 0, count: n * words)
    x.withUnsafeMutableBufferPointer { x in
      y.withUnsafeMutableBufferPointer { y in
        v.withUnsafeMutableBufferPointer { v in
          for i in 0..<p {
            let off = i * 128 * r
            for w in 0..<words {
              let b = off + w * 4
              x[w] =
                UInt32(blocks[b]) | UInt32(blocks[b + 1]) << 8 | UInt32(blocks[b + 2]) << 16
                | UInt32(blocks[b + 3]) << 24
            }
            for k in 0..<n {
              for w in 0..<words { v[k * words + w] = x[w] }
              blockMix(x, y, r)
            }
            for _ in 0..<n {
              let j = Int(x[words - 16] & UInt32(n - 1)) * words
              for w in 0..<words { x[w] ^= v[j + w] }
              blockMix(x, y, r)
            }
            for w in 0..<words {
              let b = off + w * 4
              blocks[b] = UInt8(truncatingIfNeeded: x[w])
              blocks[b + 1] = UInt8(truncatingIfNeeded: x[w] >> 8)
              blocks[b + 2] = UInt8(truncatingIfNeeded: x[w] >> 16)
              blocks[b + 3] = UInt8(truncatingIfNeeded: x[w] >> 24)
            }
          }
        }
      }
    }
    return pbkdf2OneRound(password: password, salt: blocks, length: length)
  }

  /// PBKDF2-HMAC-SHA256 with one iteration.
  private static func pbkdf2OneRound(password: [UInt8], salt: [UInt8], length: Int) -> [UInt8] {
    var out: [UInt8] = []
    out.reserveCapacity(length + 32)
    var i: UInt32 = 1
    while out.count < length {
      let index = [24, 16, 8, 0].map { UInt8(truncatingIfNeeded: i >> UInt32($0)) }
      out += Hkdf.hmacSha256(key: password, data: salt + index)
      i += 1
    }
    return Array(out.prefix(length))
  }

  /// b := BlockMix(b), with y as scratch space.
  @inline(__always)
  private static func blockMix(
    _ b: UnsafeMutableBufferPointer<UInt32>, _ y: UnsafeMutableBufferPointer<UInt32>, _ r: Int
  ) {
    withUnsafeTemporaryAllocation(of: UInt32.self, capacity: 16) { t in
      for w in 0..<16 { t.initializeElement(at: w, to: b[(2 * r - 1) * 16 + w]) }
      for i in 0..<(2 * r) {
        for w in 0..<16 { t[w] ^= b[i * 16 + w] }
        salsa208(t)
        // Even blocks go to the first half, odd blocks to the second.
        let target = (i & 1 == 0 ? i / 2 : r + i / 2) * 16
        for w in 0..<16 { y[target + w] = t[w] }
      }
    }
    for w in 0..<(32 * r) { b[w] = y[w] }
  }

  @inline(__always)
  private static func rotl(_ v: UInt32, _ n: UInt32) -> UInt32 { v << n | v >> (32 - n) }

  @inline(__always)
  private static func quarter(
    _ a: inout UInt32, _ b: inout UInt32, _ c: inout UInt32, _ d: inout UInt32
  ) {
    b ^= rotl(a &+ d, 7)
    c ^= rotl(b &+ a, 9)
    d ^= rotl(c &+ b, 13)
    a ^= rotl(d &+ c, 18)
  }

  @inline(__always)
  private static func salsa208(_ b: UnsafeMutableBufferPointer<UInt32>) {
    var x0 = b[0]
    var x1 = b[1]
    var x2 = b[2]
    var x3 = b[3]
    var x4 = b[4]
    var x5 = b[5]
    var x6 = b[6]
    var x7 = b[7]
    var x8 = b[8]
    var x9 = b[9]
    var x10 = b[10]
    var x11 = b[11]
    var x12 = b[12]
    var x13 = b[13]
    var x14 = b[14]
    var x15 = b[15]
    for _ in 0..<4 {
      quarter(&x0, &x4, &x8, &x12)
      quarter(&x5, &x9, &x13, &x1)
      quarter(&x10, &x14, &x2, &x6)
      quarter(&x15, &x3, &x7, &x11)
      quarter(&x0, &x1, &x2, &x3)
      quarter(&x5, &x6, &x7, &x4)
      quarter(&x10, &x11, &x8, &x9)
      quarter(&x15, &x12, &x13, &x14)
    }
    b[0] = b[0] &+ x0
    b[1] = b[1] &+ x1
    b[2] = b[2] &+ x2
    b[3] = b[3] &+ x3
    b[4] = b[4] &+ x4
    b[5] = b[5] &+ x5
    b[6] = b[6] &+ x6
    b[7] = b[7] &+ x7
    b[8] = b[8] &+ x8
    b[9] = b[9] &+ x9
    b[10] = b[10] &+ x10
    b[11] = b[11] &+ x11
    b[12] = b[12] &+ x12
    b[13] = b[13] &+ x13
    b[14] = b[14] &+ x14
    b[15] = b[15] &+ x15
  }
}
