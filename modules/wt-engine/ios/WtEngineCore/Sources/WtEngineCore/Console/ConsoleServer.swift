// The web console served by a phone (Kotlin twin: ConsoleServer.kt, ADR-053): the laptop hub's
// page over HTTP and HTTPS on the site Wi-Fi. This class owns everything about access: the PIN,
// the guess limit, sessions, same-origin checks, static files and the event stream. Logged-in API
// calls go to `api` (the app's JS answers them); `/api/voice` goes to `voice`. Photos and files
// (ADR-069) go straight between the browser and the store; JS only sends the message that names them.
//
// Everything runs on the engine queue. A console has a handful of connections.
import Foundation

public final class ConsoleServer {
  static let cookie = "wt_hub"
  static let sessionTtlMs: Int64 = 12 * 60 * 60 * 1_000
  static let maxConnections = 32
  static let requestTimeoutMs: Int64 = 15_000
  static let apiTimeoutMs: Int64 = 10_000
  static let notifyCoalesceMs: Int64 = 250
  static let ssePingMs: Int64 = 25_000
  /// How long a browser may take to close after the last byte. Closing first could cut it off.
  static let lingerMs: Int64 = 2_000
  private static let readBytes = 16 * 1024
  /// A file goes out in pieces of this size, so that voice on the same queue does not wait.
  static let fileBytes = 256 * 1024
  private static let filePath = "/api/file"

  private static let mime = [
    "html": "text/html; charset=utf-8", "js": "text/javascript; charset=utf-8", "css": "text/css; charset=utf-8",
    "svg": "image/svg+xml",
  ]
  private static let statusText = [
    101: "Switching Protocols", 200: "OK", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden",
    404: "Not Found", 409: "Conflict", 429: "Too Many Requests", 500: "Internal Server Error",
    503: "Service Unavailable", 504: "Gateway Timeout",
  ]
  private static let topics: Set<String> = ["state", "chat", "map", "field"]
  private static let gets: Set<String> = ["/api/state", "/api/map", "/api/chat", "/api/field"]
  private static let posts: Set<String> = ["/api/chat", "/api/field", "/api/file/get"]

  struct ApiRequest: Equatable {
    var method: String
    var path: String
    var query: String
    var body: String?
  }

  typealias Headers = [(String, String)]

  private final class Connection {
    let stream: ByteStream
    let address: String?
    let secure: Bool
    let reader = HttpRequestReader()
    var timer: EngineTimer?
    var pending = 0
    var channel: WsChannel?
    var isEvents = false
    init(_ stream: ByteStream, _ address: String?, _ secure: Bool) {
      self.stream = stream
      self.address = address
      self.secure = secure
    }
  }

  private let queue: EngineQueue
  private let random: EngineRandom
  private let nowMs: () -> Int64
  private let pin: String
  private let guardian: LoginGuard
  private let asset: (String) -> [UInt8]?
  private let api: (ApiRequest, @escaping (Int, String) -> Void) -> Void
  private let voice: (WsChannel) -> Void
  private let blobs: BlobStore
  private let store: ([UInt8], @escaping (BlobStore.Put?) -> Void) -> Void

  /// Set once an HTTPS listener is up; the page sends insecure visitors there for voice.
  var httpsPort: Int?

  private var connections: [ObjectIdentifier: Connection] = [:]
  private var sessions: [String: Int64] = [:]
  private var pendingTopics: Set<String> = []
  private var closed = false

  init(
    queue: EngineQueue, random: EngineRandom, nowMs: @escaping () -> Int64, pin: String, guardian: LoginGuard,
    asset: @escaping (String) -> [UInt8]?, blobs: BlobStore,
    store: @escaping ([UInt8], @escaping (BlobStore.Put?) -> Void) -> Void,
    api: @escaping (ApiRequest, @escaping (Int, String) -> Void) -> Void,
    voice: @escaping (WsChannel) -> Void
  ) {
    self.queue = queue
    self.random = random
    self.nowMs = nowMs
    self.pin = pin
    self.guardian = guardian
    self.asset = asset
    self.blobs = blobs
    self.store = store
    self.api = api
    self.voice = voice
  }

  static func makePin(_ random: EngineRandom, digits: Int = 6) -> String {
    var out = ""
    // 250...255 would favour the digits 0 to 5.
    while out.count < digits { for b in random.bytes(digits) where b < 250 && out.count < digits { out += String(b % 10) } }
    return out
  }

  // MARK: connections

  func accept(_ stream: ByteStream, address: String?, secure: Bool) {
    guard !closed, connections.count < Self.maxConnections else { return stream.close() }
    let c = Connection(stream, address, secure)
    connections[ObjectIdentifier(c)] = c
    c.reader.bodyLimit = { [weak self] req in
      guard let self, req.method == "POST", req.path == Self.filePath else { return nil }
      // A stranger does not get to fill the memory.
      return self.authed(req) && Self.sameOrigin(req) ? Int(BlobStore.maxBytesDefault) : 0
    }
    after(c, Self.requestTimeoutMs)
    stream.open { [weak self, weak c] ok in
      guard let self, let c else { return }
      if ok { self.read(c) } else { self.drop(c) }
    }
  }

  func close() {
    closed = true
    for c in connections.values {
      c.timer?.cancel()
      if let channel = c.channel { channel.close(code: 1_001) } else { c.stream.close() }
    }
    connections = [:]
    sessions = [:]
  }

  private func drop(_ c: Connection) {
    guard connections.removeValue(forKey: ObjectIdentifier(c)) != nil else { return }
    c.timer?.cancel()
    c.stream.close()
    c.channel?.gone()
  }

  /// Ends the connection after `ms` unless something replaces the timer.
  private func after(_ c: Connection, _ ms: Int64) {
    c.timer?.cancel()
    c.timer = queue.after(ms) { [weak self, weak c] in if let c { self?.drop(c) } }
  }

  private func read(_ c: Connection) {
    c.stream.receive(maxBytes: Self.readBytes) { [weak self, weak c] result in
      guard let self, let c, self.connections[ObjectIdentifier(c)] != nil else { return }
      guard case .bytes(let bytes) = result else { return self.drop(c) }
      switch c.reader.push(bytes) {
      case .more:
        // A file may take longer than a request, as long as it keeps coming.
        if c.reader.isUpload { self.after(c, Self.requestTimeoutMs) }
        self.read(c)
      case .bad: self.send(c, 400, "text/plain", Array("Bad request".utf8), [])
      case .request(let r, let rest): self.serve(c, r, rest)
      }
    }
  }

  // MARK: answering

  private func serve(_ c: Connection, _ req: HttpRequest, _ rest: [UInt8]) {
    if req.headers["upgrade"]?.lowercased() == "websocket" { return upgrade(c, req, rest) }
    var base: Headers = [("X-Content-Type-Options", "nosniff"), ("Referrer-Policy", "no-referrer")]
    if !req.path.hasPrefix("/api/") { return serveStatic(c, req, base) }
    base.append(("Cache-Control", "no-store"))
    if req.method == "POST" && !Self.sameOrigin(req) { return refuse(c, 403, "Cross-site request refused", base) }
    if req.path == "/api/login" && req.method == "POST" { return login(c, req, base) }
    if req.path == "/api/session" {
      let https = httpsPort.map(String.init) ?? "null"
      return json(c, 200, "{\"authed\":\(authed(req)),\"httpsPort\":\(https),\"kind\":\"phone\"}", base)
    }
    if !authed(req) { return refuse(c, 401, "Enter the console PIN shown on the phone", base) }
    if req.path == "/api/logout" && req.method == "POST" {
      if let sid = Self.sessionId(req) { sessions.removeValue(forKey: sid) }
      base.append(("Set-Cookie", "\(Self.cookie)=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict"))
      return json(c, 200, "{\"ok\":true}", base)
    }
    if req.path == "/api/events" && req.method == "GET" { return events(c) }
    if req.path == Self.filePath && req.method == "GET" { return sendFile(c, req, base) }
    if req.path == Self.filePath && req.method == "POST" { return takeFile(c, req, base) }
    let isPost = req.method == "POST" && Self.posts.contains(req.path)
    guard isPost || (req.method == "GET" && Self.gets.contains(req.path)) else { return refuse(c, 404, "Not found", base) }
    var body: String?
    if isPost {
      guard req.headers["content-type"]?.contains("application/json") == true, let bytes = req.body else {
        return refuse(c, 400, "Bad request body", base)
      }
      body = String(decoding: bytes, as: UTF8.self)
    }
    ask(c, ApiRequest(method: req.method, path: req.path, query: req.query, body: body), base)
  }

  private func ask(_ c: Connection, _ req: ApiRequest, _ base: Headers) {
    var answered = false
    let answer = { [weak self, weak c] (status: Int, text: String) in
      guard let self, let c, !answered else { return }
      answered = true
      self.json(c, status, text, base)
    }
    c.timer?.cancel()
    c.timer = queue.after(Self.apiTimeoutMs) { answer(504, "{\"error\":\"The phone did not answer\"}") }
    api(req, answer)
  }

  // MARK: photos and files

  /// The image types a console shows; anything else is only saved.
  private static func imageType(_ head: [UInt8]) -> String? {
    if head.starts(with: [0xFF, 0xD8, 0xFF]) { return "image/jpeg" }
    if head.starts(with: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) { return "image/png" }
    if head.starts(with: "GIF8".utf8) { return "image/gif" }
    return head.starts(with: "RIFF".utf8) && head.dropFirst(8).starts(with: "WEBP".utf8) ? "image/webp" : nil
  }

  /// It comes from a teammate, so a browser must never run it.
  private func sendFile(_ c: Connection, _ req: HttpRequest, _ base: Headers) {
    let hash = req.query.components(separatedBy: "&").first { $0.hasPrefix("hash=") }?.dropFirst(5) ?? ""
    let found = blobs.stat(String(hash))
    guard found.state == "complete", let first = blobs.read(String(hash), offset: 0, length: Self.fileBytes) else {
      return refuse(c, 404, "That file is not on this phone.", base)
    }
    let image = Self.imageType(Array(first.prefix(16)))
    let head = Self.head(
      200, image ?? "application/octet-stream", length: Int(found.size),
      base + [
        ("Content-Security-Policy", "default-src 'none'; sandbox"),
        ("Content-Disposition", image == nil ? "attachment" : "inline"),
      ])
    sendPiece(c, String(hash), head + first, sent: Int64(first.count), of: found.size)
  }

  private func sendPiece(_ c: Connection, _ hash: String, _ bytes: [UInt8], sent: Int64, of total: Int64) {
    if sent >= total { return sendLast(c, bytes) }
    after(c, Self.requestTimeoutMs)
    c.stream.send(bytes) { [weak self, weak c] ok in
      guard let self, let c, self.connections[ObjectIdentifier(c)] != nil else { return }
      guard ok, let next = self.blobs.read(hash, offset: sent, length: Self.fileBytes) else { return self.drop(c) }
      self.sendPiece(c, hash, next, sent: sent + Int64(next.count), of: total)
    }
  }

  /// Stores the body, then JS sends the message (`X-File-Meta` says to where and as what).
  private func takeFile(_ c: Connection, _ req: HttpRequest, _ base: Headers) {
    guard let meta = req.headers["x-file-meta"], let bytes = req.body, !bytes.isEmpty else {
      return refuse(c, 400, "File is empty or larger than 10 MB.", base)
    }
    after(c, Self.requestTimeoutMs)
    store(bytes) { [weak self, weak c] put in
      guard let self, let c, self.connections[ObjectIdentifier(c)] != nil else { return }
      guard let put else { return self.refuse(c, 400, "That file could not be stored.", base) }
      let body = "{\"hash\":\"\(put.hash)\",\"size\":\(put.size),\"meta\":\(jsonString(meta))}"
      self.ask(c, ApiRequest(method: "POST", path: Self.filePath, query: "", body: body), base)
    }
  }

  private func login(_ c: Connection, _ req: HttpRequest, _ base: Headers) {
    var base = base
    if !c.secure && !LoginGuard.isLocalAddress(c.address) {
      let https = httpsPort.map(String.init) ?? "null"
      return json(c, 403, "{\"error\":\"Use the https:// address to log in.\",\"httpsPort\":\(https)}", base)
    }
    if case .blocked(let scope, let retryMs) = guardian.check(c.address) {
      let secs = max(1, (retryMs + 999) / 1_000)
      base.append(("Retry-After", String(secs)))
      let wait = secs > 90 ? "\((secs + 59) / 60) minutes" : "\(secs) seconds"
      let what = scope == "hub" ? "Too many wrong PINs on this phone." : "Too many tries."
      return refuse(c, 429, "\(what) Try again in \(wait).", base)
    }
    let sent = (try? JSONSerialization.jsonObject(with: Data(req.body ?? []))) as? [String: Any]
    let typed = (sent?["pin"] as? String)?.trimmingCharacters(in: .whitespaces) ?? ""
    guard Hkdf.constantTimeEquals(Array(typed.utf8), Array(pin.utf8)) else {
      _ = guardian.fail(c.address)
      return refuse(c, 401, "Wrong PIN", base)
    }
    let now = nowMs()
    sessions = sessions.filter { $0.value >= now }
    let sid = ProtocolHelpers.bytesToHex(random.bytes(32))
    sessions[sid] = now + Self.sessionTtlMs
    base.append(
      (
        "Set-Cookie",
        "\(Self.cookie)=\(sid); Path=/; Max-Age=\(Self.sessionTtlMs / 1_000); HttpOnly; SameSite=Strict"
          + (c.secure ? "; Secure" : "")
      ))
    json(c, 200, "{\"ok\":true}", base)
  }

  private func serveStatic(_ c: Connection, _ req: HttpRequest, _ base: Headers) {
    let rel = req.path == "/" ? "index.html" : String(req.path.dropFirst())
    let allowed = rel.utf8.allSatisfy {
      (0x30...0x39).contains($0) || (0x41...0x5A).contains($0) || (0x61...0x7A).contains($0) || "_./-".utf8.contains($0)
    }
    guard !rel.isEmpty, allowed, !rel.contains(".."),
      let type = Self.mime[String(rel[(rel.lastIndex(of: ".").map(rel.index(after:)) ?? rel.endIndex)...])],
      let bytes = asset(rel)
    else { return send(c, 404, "text/plain", Array("Not found".utf8), base) }
    var sockets = ""
    if let host = req.headers["host"], !host.isEmpty, host.unicodeScalars.allSatisfy(Self.isHostCharacter) {
      sockets = " ws://\(host) wss://\(host)"
    }
    let policy =
      "default-src 'self'; img-src 'self' data: https://tile.openstreetmap.org; style-src 'self'; "
      + "script-src 'self'; connect-src 'self'\(sockets); frame-ancestors 'none'"
    send(c, 200, type, bytes, base + [("Cache-Control", "no-cache"), ("Content-Security-Policy", policy)])
  }

  private static func isHostCharacter(_ u: Unicode.Scalar) -> Bool {
    u.isASCII && (u.properties.isAlphabetic || u.properties.numericType != nil || "_.:[]-".unicodeScalars.contains(u))
  }

  // MARK: event stream

  private func events(_ c: Connection) {
    c.isEvents = true
    let head =
      "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\nConnection: keep-alive\r\n"
      + "X-Content-Type-Options: nosniff\r\n\r\nretry: 3000\n\n"
    push(c, head)
    ping(c)
    waitForEnd(c)
  }

  private func push(_ c: Connection, _ text: String) {
    c.stream.send(Array(text.utf8)) { [weak self, weak c] ok in if !ok, let c { self?.drop(c) } }
  }

  private func ping(_ c: Connection) {
    c.timer?.cancel()
    c.timer = queue.after(Self.ssePingMs) { [weak self, weak c] in
      guard let self, let c else { return }
      self.push(c, ": ping\n\n")
      self.ping(c)
    }
  }

  /// Reads and forgets until the browser closes.
  private func waitForEnd(_ c: Connection) {
    c.stream.receive(maxBytes: Self.readBytes) { [weak self, weak c] result in
      guard let self, let c, self.connections[ObjectIdentifier(c)] != nil else { return }
      if case .bytes = result { self.waitForEnd(c) } else { self.drop(c) }
    }
  }

  /// Tells open consoles that `topic` changed; several in a row become one.
  func notify(_ topic: String) {
    guard Self.topics.contains(topic), !closed else { return }
    let first = pendingTopics.isEmpty
    pendingTopics.insert(topic)
    if !first { return }
    _ = queue.after(Self.notifyCoalesceMs) { [weak self] in
      guard let self else { return }
      let text = self.pendingTopics.sorted().map { "event: \($0)\ndata: {}\n\n" }.joined()
      self.pendingTopics = []
      for c in self.connections.values where c.isEvents { self.push(c, text) }
    }
  }

  // MARK: voice socket

  private func upgrade(_ c: Connection, _ req: HttpRequest, _ rest: [UInt8]) {
    if req.path != "/api/voice" { return send(c, 404, nil, [], []) }
    // Browsers always send Origin on WebSocket requests; require it to be this console.
    if req.headers["origin"] == nil || !Self.sameOrigin(req) { return send(c, 403, nil, [], []) }
    if !authed(req) { return send(c, 401, nil, [], []) }
    guard req.method == "GET", req.headers["sec-websocket-version"] == "13", let key = req.headers["sec-websocket-key"],
      WsFraming.isValidKey(key)
    else { return send(c, 400, nil, [], []) }
    push(
      c,
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
        + "Sec-WebSocket-Accept: \(WsFraming.acceptKey(key))\r\n\r\n")
    c.timer?.cancel()
    c.timer = nil
    let channel = WsChannel(c.stream) { [weak self, weak c] in if let c { self?.drop(c) } }
    c.channel = channel
    voice(channel)
    channel.start(rest)
  }

  // MARK: helpers

  private static func sessionId(_ req: HttpRequest) -> String? {
    for part in (req.headers["cookie"] ?? "").split(separator: ";") {
      let kv = part.trimmingCharacters(in: .whitespaces).split(separator: "=", maxSplits: 1)
      if kv.count == 2, kv[0] == cookie, DiscoveryCodec.isLowercaseHex(String(kv[1]), 64) { return String(kv[1]) }
    }
    return nil
  }

  private func authed(_ req: HttpRequest) -> Bool {
    guard let sid = Self.sessionId(req), let until = sessions[sid] else { return false }
    return until >= nowMs()
  }

  private static func sameOrigin(_ req: HttpRequest) -> Bool {
    guard let origin = req.headers["origin"] else { return true }
    guard let r = origin.range(of: "://") else { return false }
    let host = String(origin[r.upperBound...])
    return !host.isEmpty && host == req.headers["host"]
  }

  private func refuse(_ c: Connection, _ status: Int, _ message: String, _ headers: Headers) {
    json(c, status, "{\"error\":\(jsonString(message))}", headers)
  }

  private func json(_ c: Connection, _ status: Int, _ body: String, _ headers: Headers) {
    send(c, status, "application/json; charset=utf-8", Array(body.utf8), headers)
  }

  private func send(_ c: Connection, _ status: Int, _ type: String?, _ body: [UInt8], _ headers: Headers) {
    // JS may answer after the browser has gone.
    guard connections[ObjectIdentifier(c)] != nil else { return }
    sendLast(c, Self.head(status, type, length: body.count, headers) + body)
  }

  private static func head(_ status: Int, _ type: String?, length: Int, _ headers: Headers) -> [UInt8] {
    var head = "HTTP/1.1 \(status) \(statusText[status] ?? "Status")\r\n"
    if let type { head += "Content-Type: \(type)\r\n" }
    head += "Content-Length: \(length)\r\nConnection: close\r\n"
    for (k, v) in headers { head += "\(k): \(v)\r\n" }
    return Array((head + "\r\n").utf8)
  }

  private func sendLast(_ c: Connection, _ bytes: [UInt8]) {
    after(c, Self.requestTimeoutMs)
    c.stream.send(bytes) { [weak self, weak c] ok in
      guard let self, let c else { return }
      if !ok { return self.drop(c) }
      self.after(c, Self.lingerMs)
      self.waitForEnd(c)
    }
  }
}

/// An opened WebSocket (the socket half of WsConnection.kt).
final class WsChannel: ConsoleVoiceClient {
  private static let readBytes = 16 * 1024
  private let stream: ByteStream
  private let onGone: () -> Void
  private let reader = WsFrameReader()
  private(set) var isOpen = true
  private(set) var buffered = 0

  var onText: (String) -> Void = { _ in }
  var onBinary: ([UInt8]) -> Void = { _ in }
  var onClose: () -> Void = {}

  init(_ stream: ByteStream, onGone: @escaping () -> Void) {
    self.stream = stream
    self.onGone = onGone
  }

  func start(_ first: [UInt8]) {
    handle(first)
    read()
  }

  private func read() {
    guard isOpen else { return }
    stream.receive(maxBytes: Self.readBytes) { [weak self] result in
      guard let self, self.isOpen else { return }
      guard case .bytes(let bytes) = result else { return self.onGone() }
      self.handle(bytes)
      self.read()
    }
  }

  private func handle(_ bytes: [UInt8]) {
    for e in reader.push(bytes) where isOpen {
      switch e {
      case .text(let t): onText(t)
      case .binary(let b): onBinary(b)
      case .sendPong(let p): send(WsOp.pong, p)
      case .close(let code): close(code: code)
      }
    }
  }

  func sendText(_ text: String) { send(WsOp.text, Array(text.utf8)) }
  func sendBinary(_ data: [UInt8]) { send(WsOp.binary, data) }

  private func send(_ op: UInt8, _ payload: [UInt8]) {
    guard isOpen else { return }
    let frame = WsFraming.encodeFrame(op: op, payload: payload)
    buffered += frame.count
    stream.send(frame) { [weak self] ok in
      guard let self else { return }
      self.buffered -= frame.count
      if !ok { self.onGone() }
    }
  }

  func close(code: Int) {
    guard isOpen else { return }
    // Strong: the channel has to live until its last frame is out.
    let frame = WsFraming.encodeFrame(op: WsOp.close, payload: [UInt8(truncatingIfNeeded: code >> 8), UInt8(truncatingIfNeeded: code)])
    stream.send(frame) { _ in
      self.onGone()
      self.stream.close()
    }
    end()
  }

  /// The connection is closed.
  func gone() { end() }

  private func end() {
    guard isOpen else { return }
    isOpen = false
    onClose()
  }
}
