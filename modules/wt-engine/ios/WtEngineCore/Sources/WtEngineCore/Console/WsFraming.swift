// The pure half of engine/core/console/WsConnection.kt (ADR-053): RFC 6455 server framing for
// the console voice socket. No extensions or subprotocols, client frames must be masked,
// messages capped at 64 KiB. The socket side (Network.framework) lives in the iOS runtime.
import Foundation

#if canImport(CryptoKit)
  import CryptoKit
#else
  import Crypto
#endif

public enum WsOp {
  public static let cont: UInt8 = 0x0
  public static let text: UInt8 = 0x1
  public static let binary: UInt8 = 0x2
  public static let close: UInt8 = 0x8
  public static let ping: UInt8 = 0x9
  public static let pong: UInt8 = 0xA
}

public enum WsFraming {
  public static let maxMessage = 64 * 1024
  private static let guid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

  public static func acceptKey(_ key: String) -> String {
    Data(Insecure.SHA1.hash(data: Array((key + guid).utf8))).base64EncodedString()
  }

  /// A Sec-WebSocket-Key is 16 random bytes in base64: 22 characters and "==".
  public static func isValidKey(_ key: String?) -> Bool {
    guard let key else { return false }
    let u = Array(key.utf8)
    guard u.count == 24, u[22] == 0x3D, u[23] == 0x3D else { return false }
    return u[0..<22].allSatisfy {
      (0x41...0x5A).contains($0) || (0x61...0x7A).contains($0) || (0x30...0x39).contains($0) || $0 == 0x2B || $0 == 0x2F
    }
  }

  public static func encodeFrame(op: UInt8, payload: [UInt8]) -> [UInt8] {
    let n = payload.count
    var h: [UInt8] = [0x80 | op]
    if n < 126 {
      h.append(UInt8(n))
    } else if n < 65536 {
      h += [126, UInt8(n >> 8), UInt8(n & 0xFF)]
    } else {
      h.append(127)
      for k in (0..<8).reversed() { h.append(UInt8(truncatingIfNeeded: UInt64(n) >> (8 * UInt64(k)))) }
    }
    return h + payload
  }
}

/// What the reader wants done after a push.
public enum WsReadEvent: Equatable, Sendable {
  case text(String)
  case binary([UInt8])
  case sendPong([UInt8])
  /// Close with this code and stop reading.
  case close(code: Int)
}

/// Incremental reader for client frames: push bytes as they arrive, act on the events.
public final class WsFrameReader {
  private var buf: [UInt8] = []
  private var fragments: [UInt8] = []
  private var fragmentOp: UInt8 = 0
  public private(set) var isClosed = false

  public init() {}

  public func push(_ bytes: [UInt8]) -> [WsReadEvent] {
    if isClosed { return [] }
    buf += bytes
    var events: [WsReadEvent] = []
    while !isClosed {
      guard buf.count >= 2 else { break }
      let b0 = buf[0]
      let b1 = buf[1]
      let fin = b0 & 0x80 != 0
      let op = b0 & 0x0F
      if b0 & 0x70 != 0 || b1 & 0x80 == 0 { return events + [fail(1002)] }
      var len = UInt64(b1 & 0x7F)
      var pos = 2
      if len == 126 {
        guard buf.count >= 4 else { break }
        len = UInt64(buf[2]) << 8 | UInt64(buf[3])
        pos = 4
      } else if len == 127 {
        guard buf.count >= 10 else { break }
        len = 0
        for k in 0..<8 { len = len << 8 | UInt64(buf[2 + k]) }
        pos = 10
      }
      if len > UInt64(WsFraming.maxMessage) { return events + [fail(1009)] }
      let total = pos + 4 + Int(len)
      guard buf.count >= total else { break }
      let mask = Array(buf[pos..<(pos + 4)])
      var payload = Array(buf[(pos + 4)..<total])
      for i in payload.indices { payload[i] ^= mask[i & 3] }
      buf.removeFirst(total)

      if op >= 0x8 {
        if !fin || payload.count > 125 { return events + [fail(1002)] }
        switch op {
        case WsOp.close: return events + [fail(1000)]
        case WsOp.ping: events.append(.sendPong(payload))
        case WsOp.pong: break
        default: return events + [fail(1002)]
        }
        continue
      }
      if op == WsOp.cont {
        if fragmentOp == 0 { return events + [fail(1002)] }
      } else {
        if fragmentOp != 0 { return events + [fail(1002)] }
        if op != WsOp.text && op != WsOp.binary { return events + [fail(1003)] }
        fragmentOp = op
      }
      if fragments.count + payload.count > WsFraming.maxMessage { return events + [fail(1009)] }
      fragments += payload
      if !fin { continue }
      let message = fragments
      let kind = fragmentOp
      fragments = []
      fragmentOp = 0
      events.append(kind == WsOp.text ? .text(String(decoding: message, as: UTF8.self)) : .binary(message))
    }
    return events
  }

  private func fail(_ code: Int) -> WsReadEvent {
    isClosed = true
    buf = []
    fragments = []
    return .close(code: code)
  }
}
