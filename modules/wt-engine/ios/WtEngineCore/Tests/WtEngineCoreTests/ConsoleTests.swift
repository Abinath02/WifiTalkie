// The phone's web console on whole in-memory phones, with browsers made of raw bytes.
import XCTest

@testable import WtEngineCore

private let room: UInt32 = 7

extension RuntimeTests {
  private struct Reply {
    var status = 0
    var headers: [String: String] = [:]
    var body = ""

    init(_ sent: [[UInt8]] = []) {
      let text = String(decoding: sent.flatMap { $0 }, as: UTF8.self)
      guard let gap = text.range(of: "\r\n\r\n") else { return }
      let lines = text[..<gap.lowerBound].components(separatedBy: "\r\n")
      status = Int(lines[0].split(separator: " ")[1]) ?? 0
      body = String(text[gap.upperBound...])
      for l in lines.dropFirst() {
        let kv = l.components(separatedBy: ": ")
        headers[kv[0].lowercased()] = kv.dropFirst().joined(separator: ": ")
      }
    }
  }

  private func host(_ p: FakePhone) -> String { "\(p.ip!):7400" }

  @discardableResult
  private func http(
    _ p: FakePhone, _ method: String, _ path: String, body: String? = nil, cookie: String? = nil, origin: String? = nil,
    secure: Bool = false, from: String = "10.0.0.50", extra: String = "", run ms: Int64 = 50
  ) -> Reply {
    guard let s = p.console.browse(secure: secure, from: from) else { return Reply() }
    var text = "\(method) \(path) HTTP/1.1\r\nHost: \(host(p))\r\n\(extra)"
    if let cookie { text += "Cookie: a=b; \(cookie)\r\n" }
    if let origin { text += "Origin: \(origin)\r\n" }
    if let body { text += "Content-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\n" }
    // In two pieces, as the network may deliver it.
    let bytes = Array((text + "\r\n" + (body ?? "")).utf8)
    s.send(Array(bytes.prefix(20))) { _ in }
    s.send(Array(bytes.dropFirst(20))) { _ in }
    lan.queue.run(ms)
    return Reply(s.other!.sent)
  }

  private func startConsole(_ p: FakePhone) -> JsMap { call { p.runtime.console.start(port: 7400, $0) } }
  private func pin(_ p: FakePhone) -> String { p.runtime.console.info()?.str("pin") ?? "" }

  private func logIn(_ p: FakePhone) -> String {
    let r = http(p, "POST", "/api/login", body: "{\"pin\":\"\(pin(p))\"}")
    XCTAssertEqual(r.status, 200)
    return String(r.headers["set-cookie"]?.split(separator: ";").first ?? "")
  }

  func testConsoleStartsOnlyOnlineAndServesThePage() {
    XCTAssertEqual(reason(startConsole(a)), "ENGINE_NOT_RUNNING")
    bringUp(a)
    let up = startConsole(a)
    XCTAssertEqual(reason(up), "ok")
    XCTAssertEqual(up.str("ip"), "10.0.0.1")
    XCTAssertEqual(up.int("httpPort"), 7400)
    XCTAssertEqual(up.int("httpsPort"), 7401)
    XCTAssertEqual(up.str("pin").count, 6)
    XCTAssertEqual(up.str("fingerprint").count, 95)
    XCTAssertEqual(
      a.console.open.map { "\($0.ip):\($0.port) \($0.secure)" },
      ["10.0.0.1:7400 false", "127.0.0.1:7400 false", "10.0.0.1:7401 true"])
    XCTAssertEqual(a.consoleEvents.last?["running"] as? Bool, true)
    XCTAssertFalse(a.consoleEvents.contains { "\($0)".contains(up.str("pin")) }, "the PIN is never in an event")

    let page = http(a, "GET", "/")
    XCTAssertEqual(page.status, 200)
    XCTAssertEqual(page.body, "<html>console</html>")
    XCTAssertEqual(page.headers["content-type"], "text/html; charset=utf-8")
    XCTAssertTrue(page.headers["content-security-policy"]?.contains("connect-src 'self' ws://10.0.0.1:7400") == true)
    for path in ["/../app.js", "/missing.js", "/app.txt", "/app%2ejs", "/a\\b.js", "//", "/."] {
      XCTAssertEqual(http(a, "GET", path).status, 404, path)
    }
    XCTAssertEqual(http(a, "GET", "/api/state").status, 401)
    XCTAssertEqual(http(a, "GET", "/api/session").body, "{\"authed\":false,\"httpsPort\":7401,\"kind\":\"phone\"}")
    XCTAssertEqual(http(a, "GET", "x").status, 400)
    XCTAssertEqual(http(a, "POST", "/api/login", extra: "Content-Length: 99999\r\n").status, 400)
    XCTAssertEqual(http(a, "POST", "/api/login", extra: "Transfer-Encoding: chunked\r\n").status, 400)
    XCTAssertTrue(a.consoleEvents.allSatisfy { $0.str("type") == "state" }, "nothing reached JS")
  }

  func testConsoleLoginSessionsAndApi() {
    bringUp(a)
    _ = startConsole(a)
    XCTAssertEqual(http(a, "POST", "/api/login", body: "{\"pin\":\"\"}").status, 401)
    XCTAssertEqual(http(a, "POST", "/api/login", body: "nonsense").status, 401)
    let cookie = logIn(a)
    XCTAssertTrue(cookie.hasPrefix("wt_hub="))
    XCTAssertTrue(http(a, "GET", "/api/session", cookie: cookie).body.contains("\"authed\":true"))

    var asked: [JsMap] = []
    let stop = a.runtime.console.addListener { [unowned self] e in
      guard e.str("type") == "request" else { return }
      asked.append(e)
      if e.str("path") != "/api/map" { a.runtime.console.respond(id: e.i64("id"), status: 200, body: "{\"n\":\(asked.count)}") }
    }
    defer { stop() }
    XCTAssertEqual(http(a, "GET", "/api/chat?room=2", cookie: cookie).body, "{\"n\":1}")
    XCTAssertEqual(asked.last?.str("query"), "room=2")
    XCTAssertEqual(asked.last?.isNull("body"), true)
    XCTAssertEqual(http(a, "POST", "/api/chat", body: "{\"text\":\"வணக்கம்\"}", cookie: cookie).status, 200)
    XCTAssertEqual(asked.last?.str("body"), "{\"text\":\"வணக்கம்\"}")
    // JS stays silent, and answers when nobody waits any more.
    XCTAssertEqual(http(a, "GET", "/api/map", cookie: cookie, run: 11_000).status, 504)
    a.runtime.console.respond(id: asked.last?.i64("id") ?? 0, status: 200, body: "{}")
    lan.queue.run()

    XCTAssertEqual(http(a, "POST", "/api/join/preview", body: "{}", cookie: cookie).status, 404)
    XCTAssertEqual(http(a, "POST", "/api/chat", body: "{}", cookie: cookie, origin: "http://evil.example").status, 403)
    XCTAssertEqual(http(a, "POST", "/api/chat", body: "{}", cookie: cookie, origin: "null").status, 403)
    XCTAssertEqual(http(a, "POST", "/api/chat", body: "{}", cookie: cookie, origin: "http://\(host(a))").status, 200)
    XCTAssertEqual(asked.count, 4)
    XCTAssertEqual(http(a, "GET", "/api/field", cookie: cookie).status, 200)
    XCTAssertEqual(http(a, "POST", "/api/field", body: "{\"do\":\"roll\"}", cookie: cookie).status, 200)
    XCTAssertEqual(asked.last?.str("body"), "{\"do\":\"roll\"}")
    XCTAssertEqual(http(a, "POST", "/api/field", body: "{}", cookie: cookie, origin: "http://evil.example").status, 403)
    XCTAssertEqual(http(a, "POST", "/api/state", body: "{}", cookie: cookie).status, 404)
    XCTAssertEqual(asked.count, 6)
    XCTAssertEqual(http(a, "POST", "/api/logout", body: "{}", cookie: cookie).status, 200)
    XCTAssertEqual(http(a, "GET", "/api/state", cookie: cookie).status, 401)

    // Twelve hours later a login is void.
    let second = logIn(a)
    lan.queue.run(12 * 60 * 60 * 1_000)
    XCTAssertEqual(http(a, "GET", "/api/state", cookie: second).status, 401)
  }

  func testConsoleLimitsGuessesAndPublicAddresses() {
    bringUp(a)
    _ = startConsole(a)
    for _ in 0..<5 { XCTAssertEqual(http(a, "POST", "/api/login", body: "{\"pin\":\"x\"}").status, 401) }
    let blocked = http(a, "POST", "/api/login", body: "{\"pin\":\"\(pin(a))\"}")
    XCTAssertEqual(blocked.status, 429)
    XCTAssertNotNil(blocked.headers["retry-after"])
    // Turning the console off and on does not give new guesses.
    _ = call { self.a.runtime.console.stop($0) }
    _ = startConsole(a)
    XCTAssertEqual(http(a, "POST", "/api/login", body: "{\"pin\":\"x\"}").status, 429)
    lan.queue.run(61_000)
    _ = logIn(a)
    XCTAssertEqual(http(a, "POST", "/api/login", body: "{\"pin\":\"x\"}", from: "8.8.8.8").status, 403)
    let https = http(a, "POST", "/api/login", body: "{\"pin\":\"\(pin(a))\"}", secure: true, from: "8.8.8.8")
    XCTAssertEqual(https.status, 200)
    XCTAssertTrue(https.headers["set-cookie"]?.hasSuffix("; Secure") == true)
  }

  func testConsoleEventStreamAndConnectionLimit() {
    bringUp(a)
    _ = startConsole(a)
    let cookie = logIn(a)
    let s = a.console.browse()!
    s.send(Array("GET /api/events HTTP/1.1\r\nHost: \(host(a))\r\nCookie: \(cookie)\r\n\r\n".utf8)) { _ in }
    lan.queue.run()
    for t in ["chat", "chat", "bogus", "field"] { a.runtime.console.notify(t) }
    lan.queue.run(300)
    let text = String(decoding: s.other!.sent.flatMap { $0 }, as: UTF8.self)
    XCTAssertTrue(text.contains("text/event-stream"))
    XCTAssertTrue(text.hasSuffix("retry: 3000\n\nevent: chat\ndata: {}\n\nevent: field\ndata: {}\n\n"), text)
    lan.queue.run(60_000)
    XCTAssertFalse(s.other!.closed, "pings keep it open")
    s.close()
    lan.queue.run()
    XCTAssertTrue(s.other!.closed)

    // Silent visitors: no more than 32, and not for long.
    let idle = (0..<33).map { _ in a.console.browse()! }
    lan.queue.run()
    XCTAssertEqual(idle.filter { $0.other!.closed }.count, 1)
    lan.queue.run(16_000)
    XCTAssertTrue(idle.allSatisfy { $0.other!.closed })
    XCTAssertEqual(http(a, "GET", "/").status, 200)
  }

  private final class Browser {
    let stream: FakeStream
    private let mask: [UInt8] = [9, 8, 7, 6]
    init(_ stream: FakeStream) { self.stream = stream }

    func send(_ op: UInt8, _ p: [UInt8]) {
      let head: [UInt8] = [0x80 | op, 0x80 | UInt8(p.count)]
      stream.send(head + mask + p.enumerated().map { $0.element ^ mask[$0.offset & 3] }) { _ in }
    }
    func say(_ text: String) { send(WsOp.text, Array(text.utf8)) }
    func ptt(_ room: Int) { say("{\"t\":\"ptt\",\"room\":\(room),\"down\":true}") }

    /// Small frames the phone sent after the handshake.
    var got: [(op: UInt8, data: [UInt8])] {
      stream.other!.sent.dropFirst().map { ($0[0] & 0x0F, Array($0.dropFirst(2))) }
    }
    var last: String? { got.last { $0.op == WsOp.text }.map { String(decoding: $0.data, as: UTF8.self) } }
  }

  private func openVoice(_ p: FakePhone, cookie: String?, origin: String?) -> (Browser, Int) {
    let s = p.console.browse(secure: true)!
    var t = "GET /api/voice HTTP/1.1\r\nHost: \(host(p))\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
    t += "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
    if let cookie { t += "Cookie: \(cookie)\r\n" }
    if let origin { t += "Origin: \(origin)\r\n" }
    s.send(Array((t + "\r\n").utf8)) { _ in }
    lan.queue.run()
    let r = Reply(Array(s.other!.sent.prefix(1)))
    if r.status == 101 { XCTAssertEqual(r.headers["sec-websocket-accept"], "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=") }
    return (Browser(s), r.status)
  }

  func testConsoleVoiceTalksAndListens() {
    bringUp(a, b)
    _ = startConsole(a)
    a.runtime.console.setNames([b.shortIdHex.uppercased(): "Unit-2"])
    let origin = "https://\(host(a))"
    XCTAssertEqual(openVoice(a, cookie: nil, origin: origin).1, 401)
    let cookie = logIn(a)
    XCTAssertEqual(openVoice(a, cookie: cookie, origin: nil).1, 403)
    XCTAssertEqual(openVoice(a, cookie: cookie, origin: "https://evil.example").1, 403)
    let (web, status) = openVoice(a, cookie: cookie, origin: origin)
    XCTAssertEqual(status, 101)
    web.say("{\"t\":\"listen\",\"room\":7}")
    lan.queue.run()

    // A teammate talks: the browser hears the packets.
    _ = call { self.b.runtime.pttDown(roomId: room, priority: nil, $0) }
    b.runtime.sendCapturedVoice(roomId: room, packet: [42, 43])
    lan.queue.run()
    let heard = web.got.last { $0.op == WsOp.binary }?.data ?? []
    XCTAssertEqual(heard.count, 16)
    XCTAssertEqual(Array(heard.prefix(2)), [0x02, 7])
    XCTAssertEqual(Array(heard.dropFirst(6).prefix(8)), Array(b.peerId.prefix(8)))
    XCTAssertEqual(Array(heard.suffix(2)), [42, 43])
    web.ptt(7)
    lan.queue.run()
    XCTAssertEqual(web.last, "{\"t\":\"floor\",\"ev\":\"busy\",\"room\":7,\"who\":\"Unit-2\"}")
    _ = call { self.b.runtime.pttUp(roomId: room, $0) }
    lan.queue.run(1_000)

    // The browser talks with the phone's identity; the phone's microphone stays off.
    let talking = "{\"t\":\"floor\",\"ev\":\"talking\",\"room\":7}"
    web.ptt(7)
    lan.queue.run()
    XCTAssertEqual(web.last, talking)
    XCTAssertNil(a.audio.capturing)
    XCTAssertEqual(reason(call { self.a.runtime.pttDown(roomId: room, priority: nil, $0) }), "CONSOLE_TALKING")
    XCTAssertEqual(reason(call { self.a.runtime.pttUp(roomId: room, $0) }), "CONSOLE_TALKING")
    web.send(WsOp.binary, [0x01, 7, 5, 6, 7])
    lan.queue.run()
    XCTAssertEqual(b.audio.heard.last, [5, 6, 7])
    // A browser whose audio stops loses the floor.
    lan.queue.run(3_000)
    XCTAssertEqual(web.last, "{\"t\":\"floor\",\"ev\":\"stopped\",\"room\":7}")

    XCTAssertEqual(reason(call { self.a.runtime.pttDown(roomId: room, priority: nil, $0) }), "ok")
    XCTAssertEqual(a.audio.capturing, room)
    web.ptt(7)
    lan.queue.run()
    XCTAssertEqual(web.last?.contains("\"busy\""), true, "the phone's own talk wins")
    _ = call { self.a.runtime.pttUp(roomId: room, $0) }
    // No key for the channel.
    web.ptt(8)
    lan.queue.run()
    XCTAssertEqual(web.last, "{\"t\":\"floor\",\"ev\":\"stopped\",\"room\":8}")

    // Closing the tab gives the floor back.
    lan.queue.run(1_000)
    web.ptt(7)
    lan.queue.run()
    XCTAssertEqual(web.last, talking)
    web.stream.close()
    lan.queue.run(1_000)
    XCTAssertEqual(reason(call { self.a.runtime.pttDown(roomId: room, priority: nil, $0) }), "ok")
    XCTAssertEqual(a.audio.capturing, room)
  }

  func testConsoleFollowsWifiAndSurvivesAnEngineRestart() {
    bringUp(a)
    let first = startConsole(a).str("pin")
    let cookie = logIn(a)
    let (web, status) = openVoice(a, cookie: cookie, origin: "https://\(host(a))")
    XCTAssertEqual(status, 101)
    a.move(to: nil)
    lan.queue.run()
    XCTAssertTrue(a.console.open.isEmpty)
    XCTAssertNil(a.runtime.console.info())
    XCTAssertTrue(web.stream.other!.closed)
    XCTAssertEqual(a.consoleEvents.last?["running"] as? Bool, false)
    XCTAssertEqual(a.consoleEvents.last?["wanted"] as? Bool, true)
    a.move(to: "10.0.0.77")
    lan.queue.run(100)
    XCTAssertEqual(a.runtime.console.info()?.str("ip"), "10.0.0.77")
    XCTAssertEqual(pin(a), first)
    XCTAssertEqual(http(a, "GET", "/api/state", cookie: cookie).status, 401, "a new server knows no sessions")

    _ = call { self.a.runtime.stop($0) }
    XCTAssertTrue(a.console.open.isEmpty)
    XCTAssertEqual(a.consoleEvents.last?["running"] as? Bool, false)
    XCTAssertEqual(reason(call { self.a.runtime.start($0) }), "ok")
    lan.queue.run(100)
    XCTAssertEqual(pin(a), first)

    _ = call { self.a.runtime.console.stop($0) }
    XCTAssertTrue(a.console.open.isEmpty)
    XCTAssertEqual(a.consoleEvents.last?["wanted"] as? Bool, false)
    _ = call { self.a.runtime.stop($0) }
    _ = call { self.a.runtime.start($0) }
    lan.queue.run(100)
    XCTAssertTrue(a.console.open.isEmpty, "switched off stays off")
  }

  func testConsoleStartFailures() {
    bringUp(a)
    a.console.busyPorts = [7400]
    XCTAssertEqual(reason(startConsole(a)), "PORT_IN_USE")
    XCTAssertTrue(a.console.open.isEmpty)
    XCTAssertNil(a.runtime.console.info())
    // HTTPS is optional.
    a.console.busyPorts = [7401]
    let up = startConsole(a)
    XCTAssertEqual(reason(up), "ok")
    XCTAssertTrue(up.isNull("httpsPort"))
    XCTAssertTrue(up.isNull("fingerprint"))
    a.console.hasCertificate = false
    XCTAssertEqual(reason(startConsole(a)), "ok")
    // A second start before the first has answered: both callers get an answer.
    var answers: [String] = []
    a.runtime.console.start(port: 7400) { [unowned self] in answers.append(reason($0)) }
    a.runtime.console.start(port: 7400) { [unowned self] in answers.append(reason($0)) }
    lan.queue.run()
    XCTAssertEqual(answers, ["START_FAILED", "ok"])
    _ = call { self.a.runtime.console.stop($0) }
    a.move(to: nil)
    lan.queue.run()
    XCTAssertEqual(reason(startConsole(a)), "NO_WIFI")
    a.move(to: "10.0.0.1")
    lan.queue.run(100)
    XCTAssertNil(a.runtime.console.info(), "a failed start is not repeated by itself")
  }

  func testConsolePinHasSixDigits() {
    let r = Prng(99)
    var seen = Set<Character>()
    for _ in 0..<200 {
      let pin = ConsoleServer.makePin(r)
      XCTAssertEqual(pin.count, 6)
      seen.formUnion(pin)
    }
    XCTAssertEqual(seen, Set("0123456789"))

    // 250 to 255 would make the digits 0 to 5 more likely.
    final class High: EngineRandom {
      var left: [UInt8] = [250, 255, 13, 254, 249, 0, 7, 8, 251, 6, 1, 1]
      func bytes(_ n: Int) -> [UInt8] {
        defer { left.removeFirst(n) }
        return Array(left.prefix(n))
      }
    }
    XCTAssertEqual(ConsoleServer.makePin(High()), "390786")
  }

  func testConsoleSendsAndTakesFiles() {
    bringUp(a)
    _ = startConsole(a)
    let cookie = logIn(a)
    let login = "Cookie: \(cookie)\r\n"
    var asked: [JsMap] = []
    let stop = a.runtime.console.addListener { [unowned self] e in
      guard e.str("type") == "request" else { return }
      asked.append(e)
      a.runtime.console.respond(id: e.i64("id"), status: 200, body: "{\"ok\":true}")
    }
    defer { stop() }

    /// Everything the phone sent back to `head` and `body`, as bytes.
    func raw(_ head: String, _ body: [UInt8] = []) -> (status: Int, head: String, body: [UInt8]) {
      let s = a.console.browse()!
      s.send(Array("\(head)\r\n".utf8)) { _ in }
      var rest = body[...]
      while !rest.isEmpty {
        s.send(Array(rest.prefix(200_000))) { _ in }
        rest = rest.dropFirst(200_000)
      }
      lan.queue.run(500)
      let all = s.other!.sent.flatMap { $0 }
      let gap = (0..<max(0, all.count - 3)).first { Array(all[$0..<($0 + 4)]) == [13, 10, 13, 10] } ?? all.count
      let text = String(decoding: all[..<gap], as: UTF8.self)
      return (Int(text.split(separator: " ").dropFirst().first ?? "") ?? 0, text, Array(all.dropFirst(gap + 4)))
    }
    func get(_ hash: String, _ extra: String) -> (status: Int, head: String, body: [UInt8]) {
      raw("GET /api/file?hash=\(hash) HTTP/1.1\r\nHost: \(host(a))\r\n\(extra)")
    }
    func post(_ bytes: [UInt8], _ extra: String) -> (status: Int, head: String, body: [UInt8]) {
      raw("POST /api/file HTTP/1.1\r\nHost: \(host(a))\r\nContent-Length: \(bytes.count)\r\n\(extra)", bytes)
    }

    // Larger than one piece, in both directions.
    let photo: [UInt8] = [0xFF, 0xD8, 0xFF] + (0..<600_000).map { UInt8(truncatingIfNeeded: $0 &* 31) }
    let sent = post(photo, login + "X-File-Meta: ab\"c\r\n")
    XCTAssertEqual(sent.status, 200)
    let put = BlobStore.Put(hash: a.console.blobs.list().first?.hash ?? "", size: Int64(photo.count))
    XCTAssertEqual(asked.last?.str("path"), "/api/file")
    XCTAssertEqual(
      asked.last?.str("body"), "{\"hash\":\"\(put.hash)\",\"size\":\(put.size),\"meta\":\"ab\\\"c\"}")

    let shown = get(put.hash, login)
    XCTAssertEqual(shown.status, 200)
    XCTAssertEqual(shown.body, photo)
    XCTAssertTrue(shown.head.contains("Content-Type: image/jpeg\r\n"))
    XCTAssertTrue(shown.head.contains("Content-Security-Policy: default-src 'none'; sandbox"))
    // A page from a teammate is saved, never opened.
    let page = a.console.blobs.putBytes(Array("<html><script>1</script>".utf8))!
    let saved = get(page.hash, login)
    XCTAssertTrue(saved.head.contains("Content-Type: application/octet-stream\r\n"))
    XCTAssertTrue(saved.head.contains("Content-Disposition: attachment"))
    for hash in ["", "../x", String(repeating: "0", count: 64), put.hash + "0"] {
      XCTAssertEqual(get(hash, login).status, 404, hash)
    }

    XCTAssertEqual(asked.count, 1)
    XCTAssertEqual(get(put.hash, "").status, 401)
    let meta = "X-File-Meta: ab\r\n"
    XCTAssertEqual(post([1, 2, 3], meta).status, 401)
    XCTAssertEqual(post([1, 2, 3], login + meta + "Origin: http://evil.example\r\n").status, 403)
    XCTAssertEqual(post([1, 2, 3], login).status, 400)
    XCTAssertEqual(post([], login + meta).status, 400)
    XCTAssertEqual(post([UInt8](repeating: 1, count: 10 * 1024 * 1024 + 1), login + meta).status, 400)
    XCTAssertEqual(a.console.blobs.list().count, 2)
    XCTAssertEqual(asked.count, 1)
    XCTAssertEqual(http(a, "POST", "/api/file/get", body: "{\"roomId\":1}", cookie: cookie).status, 200)
    XCTAssertEqual(asked.last?.str("path"), "/api/file/get")
  }

  func testRequestHeadersAreLimited() {
    let line = "GET / HTTP/1.1\r\nX: "
    func step(_ size: Int, end: String) -> HttpRequestReader.Step {
      HttpRequestReader().push(Array((line + String(repeating: "x", count: size - line.utf8.count - 4) + end).utf8))
    }
    let most = HttpRequestReader.maxHeaderBytes
    guard case .request(let r, rest: []) = step(most, end: "\r\n\r\n") else { return XCTFail("refused") }
    XCTAssertEqual(r.path, "/")
    XCTAssertEqual(step(most + 1, end: "\r\n\r\n"), .bad)
    XCTAssertEqual(step(most + 1, end: "xxxx"), .bad, "no end in sight")
    XCTAssertEqual(step(most, end: "xxxx"), .more)
  }

  /// Random bytes must never trap: a trap would end the app.
  func testConsoleSurvivesGarbage() {
    bringUp(a)
    _ = startConsole(a)
    let r = Prng(5)
    let pieces = [
      "GET ", "POST ", "/", " HTTP/1.1\r\n", "\r\n", ":", "Content-Length: ", "-1", "9", "\r\n\r\n", "Cookie: wt_hub=", "é",
    ]
    for _ in 0..<400 {
      let s = a.console.browse()!
      var bytes: [UInt8] = []
      for x in r.bytes(12) { bytes += x < 200 ? Array(pieces[Int(x) % pieces.count].utf8) : r.bytes(3) }
      s.send(bytes) { _ in }
      lan.queue.run(5)
      s.close()
      lan.queue.run(5)
    }
    XCTAssertEqual(http(a, "GET", "/").status, 200)
  }
}
