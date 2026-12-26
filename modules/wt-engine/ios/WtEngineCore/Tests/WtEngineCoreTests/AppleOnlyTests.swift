// Core code that needs Apple's frameworks. Runs on the GitHub Mac, not on Windows.
#if canImport(Network) && canImport(ImageIO) && canImport(SQLite3)
  import CoreGraphics
  import Foundation
  import ImageIO
  import Network
  import SQLite3
  import XCTest

  @testable import WtEngineCore

  private final class RealQueue: EngineQueue {
    private final class Timer: EngineTimer {
      let item: DispatchWorkItem
      init(_ item: DispatchWorkItem) { self.item = item }
      func cancel() { item.cancel() }
    }
    let raw = DispatchQueue(label: "wt-test")
    func post(_ block: @escaping () -> Void) { raw.async(execute: block) }
    func after(_ delayMs: Int64, _ block: @escaping () -> Void) -> EngineTimer {
      let item = DispatchWorkItem(block: block)
      raw.asyncAfter(deadline: .now() + .milliseconds(Int(delayMs)), execute: item)
      return Timer(item)
    }
    func sync<T>(_ block: () -> T) -> T { raw.sync(execute: block) }
  }

  /// Accepts the console's self-signed certificate after checking what a browser checks.
  private final class Truster: NSObject, URLSessionDelegate {
    let expected: Data
    var verdict: String?
    init(_ expected: Data) { self.expected = expected }

    func urlSession(
      _ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
      completionHandler done: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
      guard let trust = challenge.protectionSpace.serverTrust,
        let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate], let leaf = chain.first
      else { return done(.cancelAuthenticationChallenge, nil) }
      XCTAssertEqual(SecCertificateCopyData(leaf) as Data, expected)
      SecTrustSetAnchorCertificates(trust, [leaf] as CFArray)
      var error: CFError?
      verdict = SecTrustEvaluateWithError(trust, &error) ? "trusted" : "\(String(describing: error))"
      done(.useCredential, URLCredential(trust: trust))
    }
  }

  final class AppleOnlyTests: XCTestCase {
    private var tmp: URL!

    override func setUp() {
      tmp = FileManager.default.temporaryDirectory.appendingPathComponent("wt apple \(UUID().uuidString)")
      try? FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
    }

    override func tearDown() { try? FileManager.default.removeItem(at: tmp) }

    // MARK: photos

    /// Left half red, right half blue, with a position and an orientation in its metadata.
    private func photo(_ width: Int, _ height: Int, orientation: Int) throws -> URL {
      let c = try XCTUnwrap(
        CGContext(
          data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
          space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
      c.setFillColor(red: 1, green: 0, blue: 0, alpha: 1)
      c.fill(CGRect(x: 0, y: 0, width: width / 2, height: height))
      c.setFillColor(red: 0, green: 0, blue: 1, alpha: 1)
      c.fill(CGRect(x: width / 2, y: 0, width: width - width / 2, height: height))
      let url = tmp.appendingPathComponent("in-\(width)-\(orientation).jpg")
      let to = try XCTUnwrap(CGImageDestinationCreateWithURL(url as CFURL, "public.jpeg" as CFString, 1, nil))
      let meta: [CFString: Any] = [
        kCGImagePropertyOrientation: orientation,
        kCGImagePropertyGPSDictionary: [
          kCGImagePropertyGPSLatitude: 6.9, kCGImagePropertyGPSLatitudeRef: "N", kCGImagePropertyGPSLongitude: 79.8,
          kCGImagePropertyGPSLongitudeRef: "E",
        ] as [CFString: Any],
      ]
      CGImageDestinationAddImage(to, try XCTUnwrap(c.makeImage()), meta as CFDictionary)
      XCTAssertTrue(CGImageDestinationFinalize(to))
      return url
    }

    private func metadata(_ jpeg: [UInt8]) -> [CFString: Any] {
      guard let s = CGImageSourceCreateWithData(Data(jpeg) as CFData, nil) else { return [:] }
      return CGImageSourceCopyPropertiesAtIndex(s, 0, nil) as? [CFString: Any] ?? [:]
    }

    func testPhotosAreTurnedScaledAndStripped() throws {
      let src = try photo(4_000, 3_000, orientation: 6)
      let before = CGImageSourceCreateWithURL(src as CFURL, nil).flatMap { CGImageSourceCopyPropertiesAtIndex($0, 0, nil) }
      XCTAssertNotNil((before as? [CFString: Any])?[kCGImagePropertyGPSDictionary], "the test photo has a position")

      let out = try PhotoScaler.jpeg(of: src, maxEdge: 1_600, quality: 80).get()
      XCTAssertEqual([out.width, out.height], [1_200, 1_600], "upright")
      let meta = metadata(out.jpeg)
      XCTAssertNil(meta[kCGImagePropertyGPSDictionary])
      XCTAssertTrue([nil, 1].contains(meta[kCGImagePropertyOrientation] as? Int))
      XCTAssertEqual(meta[kCGImagePropertyPixelWidth] as? Int, 1_200)

      // Orientation 6: the left side of the stored picture is the top of the upright one.
      let image = try XCTUnwrap(
        CGImageSourceCreateWithData(Data(out.jpeg) as CFData, nil).flatMap { CGImageSourceCreateImageAtIndex($0, 0, nil) })
      var px = [UInt8](repeating: 0, count: 4)
      let one = try XCTUnwrap(
        CGContext(
          data: &px, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
          space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
      one.draw(image, in: CGRect(x: -600, y: -1_500, width: 1_200, height: 1_600)) // y counts from below
      XCTAssertGreaterThan(px[0], 200, "red on top")
      XCTAssertLessThan(px[2], 60)
    }

    func testSmallPhotosAreNotEnlargedAndOthersRefused() throws {
      let small = try PhotoScaler.jpeg(of: photo(320, 200, orientation: 1), maxEdge: 1_600, quality: 80).get()
      XCTAssertEqual([small.width, small.height], [320, 200])
      let text = tmp.appendingPathComponent("a.jpg")
      try Data("no picture".utf8).write(to: text)
      XCTAssertEqual(PhotoScaler.jpeg(of: text, maxEdge: 100, quality: 80).failure, .notAnImage)
      XCTAssertEqual(PhotoScaler.jpeg(of: tmp.appendingPathComponent("gone"), maxEdge: 100, quality: 80).failure, .openFailed)
      let files = FileImports(store: BlobStore(dir: tmp.appendingPathComponent("b")), shareDir: tmp)
      let r = files.importImage(uri: try photo(2_000, 1_000, orientation: 1).absoluteString, maxEdge: nil, quality: nil)
      XCTAssertEqual(r["ok"] as? Bool, true)
      XCTAssertEqual(r.int("width"), 1_600)
      XCTAssertEqual(FileImports.mime("pdf"), "application/pdf")
    }

    // MARK: map files

    private func database(_ name: String, _ sql: String) throws -> URL {
      let url = tmp.appendingPathComponent(name)
      var db: OpaquePointer?
      XCTAssertEqual(sqlite3_open(url.path, &db), SQLITE_OK)
      XCTAssertEqual(sqlite3_exec(db, sql, nil, nil, nil), SQLITE_OK)
      sqlite3_close(db)
      return url
    }

    func testMbtilesFiles() throws {
      let schema =
        "CREATE TABLE metadata (name TEXT, value TEXT); CREATE TABLE tiles (zoom_level INT, tile_column INT, tile_row INT, tile_data BLOB);"
        + "INSERT INTO metadata VALUES ('Format','pbf'),('minzoom','3'),('bounds','79.5,5.9,81.9,9.9');"
      let good = try database("sri lanka #1?.mbtiles", schema + "INSERT INTO tiles VALUES (0,0,0,x'00');")
      XCTAssertEqual(SqliteMbtiles.read(good)?["format"], "pbf")
      XCTAssertNil(SqliteMbtiles.read(try database("empty.mbtiles", schema)), "no tiles")
      XCTAssertNil(SqliteMbtiles.read(try database("other.db", "CREATE TABLE x (a INT);")))
      let maps = MapFiles(dir: tmp.appendingPathComponent("maps"), readMbtiles: SqliteMbtiles.read, wallMs: { 5 })
      let r = maps.importFile(uri: good.absoluteString)
      XCTAssertEqual(r["ok"] as? Bool, true)
      XCTAssertEqual(r.obj("file").int("minZoom"), 3)
      XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: tmp.appendingPathComponent("maps").path).count, 1)
    }

    // MARK: sockets

    /// A console on real sockets. `body` runs on the test's thread.
    private func withConsole(_ port: Int, cert: SelfCert? = nil, _ body: (_ pin: String) throws -> Void) throws {
      var identity: sec_identity_t?
      if let cert {
        identity = TlsIdentity.make(cert)
        guard identity != nil else { throw XCTSkip("no identity on a Mac: \(TlsIdentity.lastStatus)") }
      }
      let folder = FileManager.default.temporaryDirectory.appendingPathComponent("wt-console-\(UUID().uuidString)")
      defer { try? FileManager.default.removeItem(at: folder) }
      let blobs = BlobStore(dir: folder)
      let q = RealQueue()
      let server = ConsoleServer(
        queue: q, random: Prng(3), nowMs: { Int64(Date().timeIntervalSince1970 * 1_000) }, pin: "123456",
        guardian: LoginGuard(now: { 0 }), asset: { $0 == "index.html" ? [UInt8](repeating: 0x61, count: 300_000) : nil },
        blobs: blobs, store: { [blobs] bytes, done in done(blobs.putBytes(bytes)) },
        api: { r, answer in q.raw.asyncAfter(deadline: .now() + .milliseconds(20)) { answer(200, "{\"path\":\"\(r.path)\"}") } },
        voice: { channel in
          channel.onText = { [unowned channel] in channel.sendText("echo " + $0) }
          channel.onBinary = { [unowned channel] in channel.sendBinary($0.reversed()) }
        })
      let ready = expectation(description: "listening")
      var listener: NwConsoleListener?
      q.raw.sync {
        listener = NwConsoleListener(
          ip: "127.0.0.1", port: port, identity: identity, queue: q.raw,
          onReady: { ok in
            XCTAssertTrue(ok)
            ready.fulfill()
          }, onAccept: { server.accept($0, address: $1, secure: cert != nil) })
      }
      wait(for: [ready], timeout: 10)
      defer {
        q.raw.sync {
          listener?.close()
          server.close()
        }
      }
      try body("123456")
    }

    private func fetch(
      _ session: URLSession, _ url: String, post body: String? = nil
    ) throws -> (status: Int, body: Data, headers: [AnyHashable: Any]) {
      var r = URLRequest(url: try XCTUnwrap(URL(string: url)), timeoutInterval: 10)
      if let body {
        r.httpMethod = "POST"
        r.httpBody = Data(body.utf8)
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
      }
      let done = expectation(description: url)
      var result: (Int, Data, [AnyHashable: Any]) = (0, Data(), [:])
      session.dataTask(with: r) { data, response, error in
        XCTAssertNil(error)
        let h = response as? HTTPURLResponse
        result = (h?.statusCode ?? 0, data ?? Data(), h?.allHeaderFields ?? [:])
        done.fulfill()
      }.resume()
      wait(for: [done], timeout: 15)
      return result
    }

    private func useConsole(_ scheme: String, _ port: Int, _ session: URLSession, _ pin: String) throws {
      let base = "\(scheme)://127.0.0.1:\(port)"
      let page = try fetch(session, base + "/")
      XCTAssertEqual(page.status, 200)
      XCTAssertEqual(page.body.count, 300_000, "nothing is cut off at the end")
      XCTAssertEqual(try fetch(session, base + "/api/state").status, 401)
      let login = try fetch(session, base + "/api/login", post: "{\"pin\":\"\(pin)\"}")
      XCTAssertEqual(login.status, 200)
      let cookie = try XCTUnwrap((login.headers["Set-Cookie"] as? String)?.split(separator: ";").first.map(String.init))
      XCTAssertEqual(try fetch(session, base + "/api/state").body, Data("{\"path\":\"/api/state\"}".utf8))

      var r = URLRequest(url: try XCTUnwrap(URL(string: (scheme == "https" ? "wss" : "ws") + "://127.0.0.1:\(port)/api/voice")))
      r.setValue(base, forHTTPHeaderField: "Origin")
      r.setValue(cookie, forHTTPHeaderField: "Cookie")
      let socket = session.webSocketTask(with: r)
      socket.resume()
      let both = expectation(description: "echoes")
      both.expectedFulfillmentCount = 2
      for m in [URLSessionWebSocketTask.Message.string("hi"), .data(Data([1, 2, 3]))] {
        socket.send(m) { XCTAssertNil($0) }
        socket.receive { answer in
          switch try? answer.get() {
          case .string(let s): XCTAssertEqual(s, "echo hi")
          case .data(let d): XCTAssertEqual(d, Data([3, 2, 1]))
          default: XCTFail("\(answer)")
          }
          both.fulfill()
        }
      }
      wait(for: [both], timeout: 15)
      socket.cancel(with: .goingAway, reason: nil)
    }

    func testConsoleOverHttp() throws {
      let session = URLSession(configuration: .ephemeral)
      defer { session.invalidateAndCancel() }
      try withConsole(47_401) { pin in try useConsole("http", 47_401, session, pin) }
      // The same port again at once, as when Wi-Fi comes back.
      try withConsole(47_401) { _ in XCTAssertEqual(try fetch(session, "http://127.0.0.1:47401/").status, 200) }
    }

    func testConsoleOverHttps() throws {
      let cert = try SelfCert.make(ip: "192.168.1.20", nowMs: Int64(Date().timeIntervalSince1970 * 1_000))
      let truster = Truster(Data(cert.certDer))
      let session = URLSession(configuration: .ephemeral, delegate: truster, delegateQueue: nil)
      defer { session.invalidateAndCancel() }
      try withConsole(47_403, cert: cert) { pin in try useConsole("https", 47_403, session, pin) }
      XCTAssertEqual(truster.verdict, "trusted")
    }

    func testCertificateIsWhatAppleAccepts() throws {
      let cert = try SelfCert.make(ip: "192.168.1.20", nowMs: Int64(Date().timeIntervalSince1970 * 1_000))
      let c = try XCTUnwrap(SecCertificateCreateWithData(nil, Data(cert.certDer) as CFData))
      for (host, good) in [("192.168.1.20", true), ("localhost", true), ("192.168.1.21", false)] {
        var trust: SecTrust?
        SecTrustCreateWithCertificates(c, SecPolicyCreateSSL(true, host as CFString), &trust)
        let t = try XCTUnwrap(trust)
        SecTrustSetAnchorCertificates(t, [c] as CFArray)
        var error: CFError?
        XCTAssertEqual(SecTrustEvaluateWithError(t, &error), good, "\(host): \(String(describing: error))")
      }
    }

    func testListenerReportsAnAddressThatIsNotHere() {
      let q = DispatchQueue(label: "wt-test")
      let answered = expectation(description: "answer")
      let l = q.sync {
        NwConsoleListener(
          ip: "192.0.2.1", port: 47_405, identity: nil, queue: q,
          onReady: { ok in
            XCTAssertFalse(ok)
            answered.fulfill()
          }, onAccept: { _, _ in })
      }
      XCTAssertNotNil(l)
      wait(for: [answered], timeout: 15)
      q.sync { l?.close() }
    }

    // MARK: map requests

    /// At most four requests run at a time, all are answered, and a cancelled one frees its place.
    func testMapRequestsAreLimited() throws {
      let q = DispatchQueue(label: "wt-test-tiles")
      var open = 0
      var most = 0
      var streams: [ObjectIdentifier: NwStream] = [:]
      let ready = expectation(description: "listening")
      let listener = q.sync {
        NwConsoleListener(
          ip: "127.0.0.1", port: 47_407, identity: nil, queue: q, onReady: { _ in ready.fulfill() },
          onAccept: { s, _ in
            let stream = s as! NwStream
            streams[ObjectIdentifier(stream)] = stream
            stream.open { _ in
              stream.receive(maxBytes: 4_096) { _ in
                open += 1
                most = max(most, open)
                q.asyncAfter(deadline: .now() + .milliseconds(100)) {
                  open -= 1
                  stream.send(Array("HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\ntile".utf8)) { _ in
                    q.asyncAfter(deadline: .now() + .milliseconds(50)) { stream.close() }
                  }
                }
              }
            }
          })
      }
      wait(for: [ready], timeout: 10)
      defer { q.sync { listener?.close() } }
      let session = URLSession(configuration: MapRequestGate.sessionConfiguration())
      defer { session.invalidateAndCancel() }
      let all = expectation(description: "tiles")
      all.expectedFulfillmentCount = 24
      var good = 0
      let lock = NSLock()
      for i in 0..<24 {
        let task = session.dataTask(with: try XCTUnwrap(URL(string: "http://127.0.0.1:47407/\(i)"))) { data, _, _ in
          lock.lock()
          if data == Data("tile".utf8) { good += 1 }
          lock.unlock()
          all.fulfill()
        }
        task.resume()
        if i % 6 == 5 { task.cancel() }
      }
      wait(for: [all], timeout: 30)
      XCTAssertEqual(good, 20)
      q.sync {
        XCTAssertLessThanOrEqual(most, MapRequestGate.maxParallel)
        XCTAssertGreaterThan(most, 1)
      }
    }
  }

  extension Result {
    fileprivate var failure: Failure? {
      if case .failure(let e) = self { return e }
      return nil
    }
  }
#endif
