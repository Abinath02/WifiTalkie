// The console's sockets (ADR-053): Network.framework listeners bound to one address, with TLS for
// HTTPS. Here and not in the app code, so that the GitHub Mac can test it against real clients.
#if canImport(Network) && canImport(Security)
  import Foundation
  import Network
  import Security

  public final class NwConsoleListener: ConsoleListener {
    private static let bindRetries = 5
    private static let bindRetryMs = 300

    private let ip: String
    private let port: NWEndpoint.Port
    private let identity: sec_identity_t?
    private let queue: DispatchQueue
    private let onAccept: (ByteStream, String?) -> Void
    private var onReady: ((Bool) -> Void)?
    private var listener: NWListener?
    private var closed = false

    /// Call it on `queue`, where every callback arrives too. nil when the port is out of range.
    public init?(
      ip: String, port: Int, identity: sec_identity_t?, queue: DispatchQueue, onReady: @escaping (Bool) -> Void,
      onAccept: @escaping (ByteStream, String?) -> Void
    ) {
      guard let raw = UInt16(exactly: port), let p = NWEndpoint.Port(rawValue: raw) else { return nil }
      self.ip = ip
      self.port = p
      self.identity = identity
      self.queue = queue
      self.onReady = onReady
      self.onAccept = onAccept
      open(retries: Self.bindRetries)
    }

    private func parameters() -> NWParameters {
      let tcp = NWProtocolTCP.Options()
      tcp.noDelay = true
      tcp.enableKeepalive = true
      tcp.keepaliveIdle = 30
      var tls: NWProtocolTLS.Options?
      if let identity {
        let options = NWProtocolTLS.Options()
        sec_protocol_options_set_local_identity(options.securityProtocolOptions, identity)
        sec_protocol_options_set_min_tls_protocol_version(options.securityProtocolOptions, .TLSv12)
        tls = options
      }
      let p = NWParameters(tls: tls, tcp: tcp)
      p.allowLocalEndpointReuse = true
      p.requiredLocalEndpoint = .hostPort(host: NWEndpoint.Host(ip), port: port)
      return p
    }

    private func open(retries: Int) {
      guard let l = try? NWListener(using: parameters()) else { return report(false) }
      listener = l
      l.newConnectionHandler = { [weak self, weak l] connection in
        guard let self, let l, self.listener === l else { return connection.cancel() }
        self.onAccept(NwStream(connection, self.queue), Self.address(connection.endpoint))
      }
      l.stateUpdateHandler = { [weak self, weak l] state in
        guard let self, let l, self.listener === l else { return }
        switch state {
        case .ready: self.report(true)
        case .failed, .waiting:
          // After ready this means the address is gone; the host then opens a new listener.
          guard self.onReady != nil else { return }
          l.cancel()
          self.listener = nil
          if retries == 0 { return self.report(false) }
          // The port of a console closed a moment ago is free only once the system lets go of it.
          self.queue.asyncAfter(deadline: .now() + .milliseconds(Self.bindRetryMs)) { [weak self] in
            if let self, !self.closed { self.open(retries: retries - 1) }
          }
        default: break
        }
      }
      l.start(queue: queue)
    }

    /// Never from inside `init`, whose caller does not have the listener yet.
    private func report(_ ok: Bool) {
      queue.async { [weak self] in
        guard let self, !self.closed, let done = self.onReady else { return }
        self.onReady = nil
        done(ok)
      }
    }

    public func close() {
      closed = true
      onReady = nil
      listener?.cancel()
      listener = nil
    }

    private static func address(_ endpoint: NWEndpoint) -> String? {
      guard case .hostPort(let host, _) = endpoint else { return nil }
      // An interface may follow: fe80::1%en0.
      return "\(host)".split(separator: "%").first.map(String.init)
    }
  }

  public enum TlsIdentity {
    private static let label = "WifiTalkie console"
    /// Of the last keychain call, for diagnosis.
    static private(set) var lastStatus = errSecSuccess

    /// iOS hands out identities only from the keychain, so key and certificate are put there.
    public static func make(_ cert: SelfCert) -> sec_identity_t? {
      let keyKind: [CFString: Any] = [
        kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom, kSecAttrKeyClass: kSecAttrKeyClassPrivate,
      ]
      guard let key = SecKeyCreateWithData(Data(cert.keyX963) as CFData, keyKind as CFDictionary, nil),
        let certificate = SecCertificateCreateWithData(nil, Data(cert.certDer) as CFData)
      else { return nil }
      remove()
      let items: [[CFString: Any]] = [
        [
          kSecClass: kSecClassKey, kSecValueRef: key, kSecAttrLabel: label,
          kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ],
        [
          kSecClass: kSecClassCertificate, kSecValueRef: certificate, kSecAttrLabel: label,
          kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ],
      ]
      for item in items {
        lastStatus = SecItemAdd(item as CFDictionary, nil)
        guard lastStatus == errSecSuccess || lastStatus == errSecDuplicateItem else { return nil }
      }
      let query: [CFString: Any] = [
        kSecClass: kSecClassIdentity, kSecMatchLimit: kSecMatchLimitAll, kSecReturnRef: true,
      ]
      var found: CFTypeRef?
      lastStatus = SecItemCopyMatching(query as CFDictionary, &found)
      guard lastStatus == errSecSuccess, let all = found as? [SecIdentity] else { return nil }
      for identity in all {
        var own: SecCertificate?
        if SecIdentityCopyCertificate(identity, &own) == errSecSuccess, let own,
          SecCertificateCopyData(own) as Data == Data(cert.certDer)
        {
          return sec_identity_create(identity)
        }
      }
      return nil
    }

    /// Leaves nothing of an earlier certificate behind.
    static func remove() {
      for kind in [kSecClassKey, kSecClassCertificate] {
        SecItemDelete([kSecClass: kind, kSecAttrLabel: label] as [CFString: Any] as CFDictionary)
      }
    }
  }
#endif
