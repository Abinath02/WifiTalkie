// OpenFreeMap allows at most 4 parallel requests for area downloads (ADR-046). MapLibre on iOS
// starts up to 20, and URLSession's own limit counts connections, not requests (HTTP/2 puts them
// all on one). So MapLibre's session gets this protocol, which passes requests on 4 at a time.
#if canImport(Darwin)
  import Foundation

  public final class MapRequestGate: URLProtocol, @unchecked Sendable {
    public static let maxParallel = 4

    /// For `MLNNetworkConfiguration.sessionConfiguration`, set before any map exists.
    public static func sessionConfiguration() -> URLSessionConfiguration {
      let c = URLSessionConfiguration.default
      c.protocolClasses = [MapRequestGate.self] + (c.protocolClasses ?? [])
      return c
    }

    private static let session: URLSession = {
      // MapLibre keeps its own tile cache.
      let c = URLSessionConfiguration.ephemeral
      c.urlCache = nil
      c.requestCachePolicy = .reloadIgnoringLocalCacheData
      return URLSession(configuration: c)
    }()

    private static let lock = NSLock()
    private static var running = 0
    private static var waiting: [MapRequestGate] = []

    private var transfer: URLSessionDataTask?
    private var stopped = false
    private var holdsSlot = false
    /// The loading system expects every answer on the thread that called `startLoading`.
    private var loop: CFRunLoop?

    public override class func canInit(with request: URLRequest) -> Bool {
      let scheme = request.url?.scheme?.lowercased()
      return scheme == "http" || scheme == "https"
    }

    public override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    public override func startLoading() {
      loop = CFRunLoopGetCurrent()
      Self.lock.lock()
      Self.waiting.append(self)
      Self.lock.unlock()
      Self.startNext()
    }

    public override func stopLoading() {
      Self.lock.lock()
      stopped = true
      Self.waiting.removeAll { $0 === self }
      let t = transfer
      Self.lock.unlock()
      t?.cancel()
      release()
    }

    private static func startNext() {
      lock.lock()
      var start: [MapRequestGate] = []
      while running < maxParallel, !waiting.isEmpty {
        running += 1
        let next = waiting.removeFirst()
        next.holdsSlot = true
        start.append(next)
      }
      lock.unlock()
      for g in start { g.send() }
    }

    private func release() {
      Self.lock.lock()
      let held = holdsSlot
      holdsSlot = false
      if held { Self.running -= 1 }
      Self.lock.unlock()
      if held { Self.startNext() }
    }

    private func send() {
      let t = Self.session.dataTask(with: request) { [self] data, response, error in
        release()
        answer { [self] in
          if let response {
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            if let data { client?.urlProtocol(self, didLoad: data) }
            client?.urlProtocolDidFinishLoading(self)
          } else {
            client?.urlProtocol(self, didFailWithError: error ?? URLError(.unknown))
          }
        }
      }
      Self.lock.lock()
      let cancelled = stopped
      transfer = t
      Self.lock.unlock()
      if cancelled { release() } else { t.resume() }
    }

    private func answer(_ body: @escaping () -> Void) {
      guard let loop else { return }
      CFRunLoopPerformBlock(loop, CFRunLoopMode.defaultMode.rawValue) { [self] in
        Self.lock.lock()
        let silent = stopped
        Self.lock.unlock()
        if !silent { body() }
      }
      CFRunLoopWakeUp(loop)
    }
  }
#endif
