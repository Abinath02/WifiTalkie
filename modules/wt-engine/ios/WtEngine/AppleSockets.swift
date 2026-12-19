// Voice/floor datagrams over one BSD socket, and links over Network.framework.
//
// UDP stays with BSD sockets: peers check that packets come from the announced port, and one
// socket sends to every teammate from it. Network.framework wants a connection per teammate.
import Foundation
import Network

#if canImport(WtEngineCore)
  import WtEngineCore
#endif

final class BsdUdpSocket: UdpTransport {
  private static let maxDatagram = 1_500
  private static let maxPerWakeup = 64

  private let queue: DispatchQueue
  private var fd: Int32 = -1
  private var source: DispatchSourceRead?
  private(set) var localPort = 0
  var onDead: (() -> Void)?
  var isAlive: Bool { fd >= 0 }

  init(_ queue: DispatchQueue) { self.queue = queue }

  func start(port: Int, onDatagram: @escaping (String, Int, [UInt8]) -> Void) -> Int? {
    stop()
    let s = socket(AF_INET, SOCK_DGRAM, 0)
    guard s >= 0 else { return nil }
    var one: Int32 = 1
    let size = socklen_t(MemoryLayout<Int32>.size)
    setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &one, size)
    setsockopt(s, SOL_SOCKET, SO_NOSIGPIPE, &one, size)
    _ = fcntl(s, F_SETFL, fcntl(s, F_GETFL, 0) | O_NONBLOCK)
    var address = Self.address(INADDR_ANY, port)
    let bound = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(s, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
    }
    guard bound == 0 else {
      close(s)
      return nil
    }
    let src = DispatchSource.makeReadSource(fileDescriptor: s, queue: queue)
    src.setEventHandler { [weak self] in self?.drain(s, onDatagram) }
    // The descriptor may only be closed once the source has let go of it.
    src.setCancelHandler { close(s) }
    fd = s
    source = src
    localPort = port
    src.resume()
    return port
  }

  func stop() {
    fd = -1
    localPort = 0
    source?.cancel()
    source = nil
  }

  private func drain(_ s: Int32, _ onDatagram: (String, Int, [UInt8]) -> Void) {
    var buffer = [UInt8](repeating: 0, count: Self.maxDatagram)
    for _ in 0..<Self.maxPerWakeup {
      if fd != s { return } // stopped while handling the previous datagram
      var from = sockaddr_in()
      var fromSize = socklen_t(MemoryLayout<sockaddr_in>.size)
      let n = withUnsafeMutablePointer(to: &from) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { recvfrom(s, &buffer, Self.maxDatagram, 0, $0, &fromSize) }
      }
      if n < 0 {
        let code = errno
        if code == EINTR { continue }
        if code != EAGAIN && code != EWOULDBLOCK { died() }
        return
      }
      if n == 0 { continue }
      let ip = withUnsafePointer(to: &from) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { ipv4Text($0) }
      }
      if let ip { onDatagram(ip, Int(UInt16(bigEndian: from.sin_port)), Array(buffer[0..<n])) }
    }
  }

  func send(ip: String, port: Int, bytes: [UInt8]) -> UdpSendResult {
    guard fd >= 0 else { return .err("SOCKET_CLOSED") }
    var address = Self.address(0, port)
    guard inet_pton(AF_INET, ip, &address.sin_addr) == 1 else { return .err("BAD_ADDRESS") }
    let s = fd
    let n = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        sendto(s, bytes, bytes.count, 0, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
      }
    }
    if n == bytes.count { return .ok }
    let code = errno
    if code == EPIPE || code == ENOTCONN || code == EBADF { died() }
    return .err("ERRNO_\(code)")
  }

  /// iOS took the socket away while the app was suspended.
  private func died() {
    stop()
    queue.async { [weak self] in
      guard let self, !self.isAlive else { return }
      self.onDead?()
    }
  }

  private static func address(_ ip: in_addr_t, _ port: Int) -> sockaddr_in {
    var a = sockaddr_in()
    a.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    a.sin_family = sa_family_t(AF_INET)
    a.sin_port = in_port_t(truncatingIfNeeded: port).bigEndian
    a.sin_addr.s_addr = ip
    return a
  }
}

final class NwStream: ByteStream {
  private let connection: NWConnection
  private let queue: DispatchQueue
  private var opened: ((Bool) -> Void)?

  init(_ connection: NWConnection, _ queue: DispatchQueue) {
    self.connection = connection
    self.queue = queue
  }

  func open(_ done: @escaping (Bool) -> Void) {
    opened = done
    connection.stateUpdateHandler = { [weak self] state in
      switch state {
      case .ready: self?.report(true)
      // "waiting" is a refused or unreachable peer. JS dials again with its own back-off.
      case .failed, .waiting, .cancelled: self?.report(false)
      default: break
      }
    }
    connection.start(queue: queue)
  }

  /// After the first answer, errors arrive through `receive` and `send`.
  private func report(_ ok: Bool) {
    guard let done = opened else { return }
    opened = nil
    done(ok)
  }

  func receive(maxBytes: Int, _ done: @escaping (StreamRead) -> Void) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: maxBytes) { data, _, isComplete, error in
      if let data, !data.isEmpty {
        done(.bytes([UInt8](data)))
      } else if error != nil {
        done(.failed)
      } else {
        done(isComplete ? .eof : .bytes([]))
      }
    }
  }

  func send(_ bytes: [UInt8], _ done: @escaping (Bool) -> Void) {
    connection.send(content: Data(bytes), completion: .contentProcessed { error in done(error == nil) })
  }

  func close() {
    opened = nil
    connection.stateUpdateHandler = nil
    connection.cancel()
  }
}

final class NwTcpTransport: TcpTransport {
  private static let bindRetries = 5
  private static let bindRetryMs = 300

  private let queue: DispatchQueue
  private var listener: NWListener?
  private(set) var localPort = 0
  var onDead: (() -> Void)?
  var isAlive: Bool { listener != nil && localPort > 0 }

  init(_ queue: DispatchQueue) { self.queue = queue }

  private static func parameters() -> NWParameters {
    let tcp = NWProtocolTCP.Options()
    tcp.noDelay = true
    tcp.enableKeepalive = true
    let p = NWParameters(tls: nil, tcp: tcp)
    p.allowLocalEndpointReuse = true
    return p
  }

  func listen(port: Int, onReady: @escaping (Int?) -> Void, onAccept: @escaping (ByteStream) -> Void) {
    stopListening()
    open(port: port, retries: Self.bindRetries, onReady: onReady, onAccept: onAccept)
  }

  private func open(
    port: Int, retries: Int, onReady: @escaping (Int?) -> Void, onAccept: @escaping (ByteStream) -> Void
  ) {
    guard let nwPort = NWEndpoint.Port(rawValue: UInt16(truncatingIfNeeded: port)),
      let l = try? NWListener(using: Self.parameters(), on: nwPort)
    else {
      queue.async { onReady(nil) }
      return
    }
    listener = l
    var answered = false
    l.newConnectionHandler = { [weak self, weak l] connection in
      guard let self, let l, self.listener === l else { return connection.cancel() }
      onAccept(NwStream(connection, self.queue))
    }
    l.stateUpdateHandler = { [weak self, weak l] state in
      guard let self, let l, self.listener === l else { return }
      switch state {
      // Without any network the listener waits and gets ready by itself later. That is not an
      // error: the engine may start before Wi-Fi is there.
      case .ready, .waiting:
        self.localPort = port
        if !answered {
          answered = true
          onReady(port)
        }
      case .failed:
        l.cancel()
        self.listener = nil
        self.localPort = 0
        if answered {
          self.onDead?()
        } else if retries > 0 {
          // The port of a listener closed a moment ago is free only once the system lets go of it.
          self.reopenLater(port, retries - 1, onReady, onAccept)
        } else {
          onReady(nil)
        }
      default: break
      }
    }
    l.start(queue: queue)
  }

  private var generation = 0

  private func reopenLater(
    _ port: Int, _ retries: Int, _ onReady: @escaping (Int?) -> Void, _ onAccept: @escaping (ByteStream) -> Void
  ) {
    let mine = generation
    queue.asyncAfter(deadline: .now() + .milliseconds(Self.bindRetryMs)) { [weak self] in
      guard let self, self.generation == mine else { return }
      self.open(port: port, retries: retries, onReady: onReady, onAccept: onAccept)
    }
  }

  func dial(host: String, port: Int, lanOnly: Bool) -> ByteStream {
    let p = Self.parameters()
    p.allowLocalEndpointReuse = false
    p.preferNoProxies = true
    if lanOnly { p.prohibitedInterfaceTypes = [.cellular] }
    let nwPort = NWEndpoint.Port(rawValue: UInt16(truncatingIfNeeded: port)) ?? .any
    return NwStream(NWConnection(host: NWEndpoint.Host(host), port: nwPort, using: p), queue)
  }

  func stopListening() {
    generation += 1
    listener?.cancel()
    listener = nil
    localPort = 0
  }
}
