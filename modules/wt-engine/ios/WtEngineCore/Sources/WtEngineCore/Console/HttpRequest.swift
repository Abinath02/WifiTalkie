// One HTTP/1.1 request from a browser. Limits as in ConsoleServer.kt (ADR-053).
import Foundation

struct HttpRequest: Equatable {
  var method: String
  var path: String
  var query: String
  /// Names in lower case; the last one wins.
  var headers: [String: String]
  var body: [UInt8]?
}

/// Push bytes as they arrive until it answers.
final class HttpRequestReader {
  static let maxHeaderBytes = 16 * 1024
  static let maxBodyBytes = 16 * 1024

  enum Step: Equatable {
    case more
    /// `rest` was sent behind the request: the first WebSocket frames.
    case request(HttpRequest, rest: [UInt8])
    case bad
  }

  /// The largest body of this request. A body over it is not read: `body` stays nil then.
  /// Without it, `maxBodyBytes` counts, and a larger body is `bad`.
  var bodyLimit: (HttpRequest) -> Int? = { _ in nil }
  /// The headers are in, and a body that `bodyLimit` allows is on its way.
  private(set) var isUpload = false

  private var buf: [UInt8] = []
  private var searched = 0
  private var head: (request: HttpRequest, bodyAt: Int, length: Int?)?

  func push(_ bytes: [UInt8]) -> Step {
    buf += bytes
    if head == nil {
      guard let end = headerEnd() else { return buf.count > Self.maxHeaderBytes ? .bad : .more }
      guard end <= Self.maxHeaderBytes, let parsed = Self.parse(buf[..<(end - 4)]) else { return .bad }
      var length: Int?
      if let text = parsed.headers["content-length"] {
        guard let n = Int(text), n >= 0 else { return .bad }
        if let limit = bodyLimit(parsed) {
          if n > limit { return .request(parsed, rest: []) }
          isUpload = true
        } else if n > Self.maxBodyBytes {
          return .bad
        }
        length = n
      } else if parsed.headers["transfer-encoding"] != nil {
        return .bad
      }
      head = (parsed, end, length)
    }
    guard let head else { return .more }
    let end = head.bodyAt + (head.length ?? 0)
    if buf.count < end { return .more }
    var request = head.request
    if head.length != nil { request.body = Array(buf[head.bodyAt..<end]) }
    return .request(request, rest: Array(buf[end...]))
  }

  /// Position behind the empty line.
  private func headerEnd() -> Int? {
    var i = searched
    while i + 4 <= buf.count {
      if buf[i] == 13, buf[i + 1] == 10, buf[i + 2] == 13, buf[i + 3] == 10 { return i + 4 }
      i += 1
    }
    searched = i
    return nil
  }

  private static func parse(_ bytes: ArraySlice<UInt8>) -> HttpRequest? {
    // Latin-1: every byte is one character, so nothing can fail or merge.
    let text = String(String.UnicodeScalarView(bytes.map { Unicode.Scalar($0) }))
    let lines = text.components(separatedBy: "\r\n")
    let parts = lines[0].components(separatedBy: " ")
    guard parts.count == 3, parts[2].hasPrefix("HTTP/1."), parts[1].hasPrefix("/") else { return nil }
    var headers: [String: String] = [:]
    for line in lines.dropFirst() where !line.isEmpty {
      guard let colon = line.firstIndex(of: ":"), colon != line.startIndex else { return nil }
      headers[line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()] =
        line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
    }
    let target = parts[1]
    let mark = target.firstIndex(of: "?")
    return HttpRequest(
      method: parts[0], path: String(target[..<(mark ?? target.endIndex)]),
      query: mark.map { String(target[target.index(after: $0)...]) } ?? "", headers: headers, body: nil)
  }
}
